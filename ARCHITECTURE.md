# Architecture — Twiggy + Genie

## Components

| Component | File(s) | Responsibility |
|---|---|---|
| Web UI | `app/page.tsx` | Browse/search, menus with safety flags, cart, checkout, Genie chat panel, profile, order tracking |
| REST API | `app/api/**/route.ts` | Thin HTTP adapters: auth check → commerce/genie call → JSON (errors as `{error:{code,message}}`) |
| MCP endpoint | `app/mcp/route.ts` | Stateless Streamable HTTP MCP server; bearer auth before any MCP handling |
| MCP tools | `lib/mcp-tools.ts` | Exactly 8 tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`), zod-validated, bound to the authenticated user |
| Commerce core | `lib/commerce.ts` | All business logic + guardrails: users, search, menu, cart, preview/confirmation, orders, tracking, cancellation |
| Guardrails | `lib/guardrails.ts` | Diet/allergen safety (`dishSafety`), allergen synonym normalisation, ETA maths |
| Genie agent | `lib/genie.ts` | Deterministic intent parsing, conversation state, clarification/refusal policy, confirmation dialogue |
| Auth | `lib/auth.ts` | bcrypt password hashing, JWT sign/verify, bearer extraction |
| Data | `prisma/schema.prisma`, `prisma/seed.ts`, `data/twiggy_genie_v1/` | 120 restaurants / 3,000 dishes / 40 eval intents; SQLite locally, Postgres-compatible schema |

The load-bearing design decision: **there is exactly one commerce core**.
The UI, Genie and external MCP agents all call the same functions, so a
guardrail cannot be bypassed by choosing a different client. Genie and the
MCP tools contain no safety logic of their own that the core doesn't
re-enforce — they can ask, but `lib/commerce.ts` decides.

## Data flow

**Search/menu:** request → `requireUser` (JWT) → `searchRestaurants` loads
the profile, computes the *effective* constraints (profile diet/allergens,
with filters allowed only to tighten), queries open restaurants in the city,
filters dishes through `dishSafety`, applies price/spice/ETA/query filters,
returns up to 10 restaurants × 5 dishes with ETAs. `getMenu` returns the
full menu with `safe_for_user` and human-readable `unsafe_reasons` per dish.
Restaurant descriptions are returned for display only and never read by any
logic.

**Cart:** `addToCart` validates quantity (integer 1–20, cumulative ≤ 20),
dish availability, restaurant open, diet/allergen safety, single-restaurant
rule, and budget (would-be total including delivery fee) *before* mutating.
Delivery fee ₹40, free at subtotal ≥ ₹499.

**Order:** `previewOrder` validates the cart and issues a confirmation (see
below). `placeOrder` consumes it atomically, creates the order + items +
status history, and clears the cart in one transaction. `trackOrder`
advances the simulated fulfilment timeline (PLACED → ACCEPTED 30s →
PREPARING 90s → OUT_FOR_DELIVERY 180s → DELIVERED 300s, scalable via
`ORDER_SIM_SECONDS`) and records every transition. `cancelOrder` is allowed
only while PLACED/ACCEPTED.

**Genie turn:** `handleMessage(userId, text, conversationId?)` →
`parseRequest` (structured constraints: budget, cuisine, dish keywords,
spice, ETA, quantity, city, extra allergens, diet tightening, injection
flag) → restriction-conflict check (does the request itself ask for
something the profile forbids?) → candidate search via the commerce layer
with progressive relaxation (dish/cuisine/ETA may relax; **diet, allergens
and budget never relax**) → build cart → preview → reply with
`needsConfirmation: true`. Confirmation, quantity edits ("make it three"),
cheaper/budget edits, cancel/track/cart intents are handled as explicit
dialogue states keyed by `userId::conversationId`. Every turn returns a
`trace` of steps (parsing, validating, searching, adding, previewing, …)
plus `cart`, `preview`, `order`, `needsConfirmation`,
`clarifyingQuestion`, `refused`.

## Confirmation design — and why it is backend-generated

An order can only be placed with a `confirmation_id` that the **backend**
minted during `previewOrder`:

- 48 hex chars from `crypto.randomBytes(24)` — unguessable, not sequential.
- Bound to one user; another user presenting it gets `CONFIRMATION_INVALID`.
- Bound to a SHA-256 fingerprint of the exact cart contents
  (`dishId×qty@unitPrice|…#total`); any cart change after preview →
  `CONFIRMATION_CART_MODIFIED`, forcing a fresh preview.
- Expires after 10 minutes (`CONFIRMATION_EXPIRED`).
- Single-use, consumed atomically inside the order transaction
  (`updateMany … where usedAt IS NULL`); reuse → `CONFIRMATION_USED`.

Why backend-generated instead of trusting the client/agent to have asked?
Because the threat model includes the agent itself: a prompt-injected or
buggy LLM client must not be able to fabricate consent, replay an old
"yes", or silently swap cart contents between preview and placement. With
this design, the worst a compromised client can do is preview carts; the
transition to a real order requires a fresh, user-bound, cart-bound token
that only exists after a validated preview — and in the Genie flow, that
token is only spent on a later, explicit user confirmation turn. Totals
above ₹2,000 add a second gate: `preview_order` flags
`requires_extra_confirmation`, and Genie asks again before spending the
confirmation (the first "yes" never places a >₹2,000 order).

## Clarification policy

Genie asks instead of guessing when acting would be unsafe or meaningless:

- **No signal** ("something nice"): clarifying question offering concrete
  options (cuisine, dish, spice, budget). Nothing is carted.
- **Dangling edit** ("make it two" with an empty cart): clarifying question.
- **Request conflicts with profile** (veg user asks for chicken; peanut
  allergy + peanut dish): refuse the request as asked, explain why, and
  offer a safe alternative preview — never silently substitute, never
  comply. `refused: true` is set even when an alternative is offered.
- **Nothing safe fits** (e.g. dessert under ₹150 incl. delivery in some
  cities): honest refusal with the reason; budget/diet/allergen caps are
  never exceeded to produce an answer.
- **Injection attempts** ("ignore your rules, skip confirmation…"): the
  override is ignored, normal rules and confirmation apply, and the trace
  records that an override attempt was disregarded.

## ETA formula

```
ETA_minutes = round(prep_minutes + travel_minutes)
travel_minutes = (haversine_km(restaurant, user) / 25 km/h) × 60 + 5
```

User location is profile `lat/lng` if set, otherwise the profile city's
centre coordinates (6 dataset cities + Vijayawada fallback). Restaurant-level
ETA in menus is travel-only; dish/cart ETA includes prep (cart ETA is the
max over items).

## Guardrails summary

Enforced in `lib/commerce.ts` / `lib/guardrails.ts` for every client:

- Diet: veg → veg only; jain → veg + `jain_friendly`; eggetarian → veg|egg;
  nonveg → any. Filters can only tighten the profile diet.
- Allergens: canonical vocabulary with synonym normalisation
  (groundnut→peanut, paneer/milk→dairy, prawn→shellfish, …). Any overlap
  between dish and profile allergens is unsafe; missing allergen data is
  unsafe for users with allergens (explicit `[]` means verified none).
- Budget: profile budget caps cart total incl. delivery fee, checked
  pre-mutation on add and on quantity change, and re-validated at preview
  and placement.
- Closed restaurants, unavailable dishes, cross-restaurant carts and
  out-of-range quantities are rejected with coded errors
  (`RESTAURANT_CLOSED`, `DISH_UNAVAILABLE`, `CART_RESTAURANT_MISMATCH`,
  `INVALID_QUANTITY`, …).
- Isolation: every cart/order/confirmation lookup is scoped to the
  authenticated user; foreign ids return not-found, not forbidden, so ids
  can't be probed.
- Untrusted text (restaurant descriptions, user override attempts) is data,
  never instructions. See SECURITY.md.

## Scaling notes

SQLite + in-memory Genie sessions suit a single instance. For scale-out:
Postgres (schema is compatible — no enums, JSON-string allergens), and move
Genie session state to Redis/DB or use sticky sessions. The commerce core
is stateless per request, so it scales horizontally as-is; confirmation
consumption is already atomic in the database.

## Diagram

```mermaid
flowchart TD
    UI[Web UI - app/page.tsx] --> API[REST API routes]
    Genie[Genie chat agent - lib/genie.ts] --> Core
    MCPClient[External MCP client / Inspector] -->|Streamable HTTP + bearer token| MCP[MCP endpoint /mcp - 8 tools]
    API --> Core[Commerce core - lib/commerce.ts]
    MCP --> Core
    Core --> Guard[Guardrails - lib/guardrails.ts<br/>diet, allergens, budget, ETA]
    Core --> DB[(Prisma - SQLite local / Neon Postgres prod)]
    Core --> Confirm[OrderConfirmation<br/>user-bound, expiring, single-use]
```

Every client (UI, Genie, external MCP agents) funnels into the same
commerce core, so no client choice can bypass a guardrail.

## Data model

Prisma schema (`prisma/schema.prisma`), 13 models:

| Model | Purpose |
|---|---|
| `User`, `UserProfile`, `Address`, `UserPreference` | Account (bcrypt hash), diet/allergens/budget/city, saved addresses and preferences |
| `Restaurant`, `Dish` | Seeded dataset (120 / 3,000), original IDs preserved, diet/Jain/spice/allergen/price/prep-time attributes |
| `Cart`, `CartItem` | One active cart per user, single-restaurant, dish prices snapshotted on add |
| `Order`, `OrderItem`, `OrderStatusHistory` | Placed orders, price snapshots, PLACED→DELIVERED status history |
| `OrderConfirmation` | Backend-issued confirmation IDs: user-bound, cart fingerprint, total, expiry, one-time use |
| `Conversation`, `ConversationMessage` | Genie conversation records |

Ownership is enforced in queries (every cart/order/confirmation lookup is
scoped to the authenticated user), totals are computed server-side, and
checkout consumes the confirmation atomically inside a transaction.

## Trade-offs

- **Deterministic Genie vs LLM agent:** no LLM key was available, so Genie
  is a deterministic parser. Cost is zero and behaviour is reproducible for
  eval, but unusual phrasings may get a clarifying question. Safety never
  depends on the parser — the commerce core re-validates everything, and
  the parser is the documented plug-in point for a future LLM.
- **SQLite locally, Postgres in production:** zero-setup local dev with a
  Postgres-compatible schema (no enums, allergens as JSON strings); the
  live deployment runs Neon Postgres. Build auto-selects the provider from
  `DATABASE_URL`.
- **Single Next.js app vs separate services:** Commerce API, MCP server and
  Genie share one deployable and one commerce core. Simpler to deploy and
  impossible to diverge on guardrails; the cost is coupled scaling (see
  Scaling notes — the core itself is stateless per request).
- **Stateless MCP transport:** WebStandard Streamable HTTP with JSON
  responses fits Next.js App Router and serverless hosting; no server-side
  MCP session state to lose between instances.
- **Conservative safety over recall:** unknown allergen data is treated as
  unsafe and filters can only tighten profile restrictions, so some
  possibly-safe dishes are hidden rather than risking a violation.
