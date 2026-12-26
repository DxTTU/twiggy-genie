# Twiggy + Genie

**Repo:** https://github.com/DxTTU/twiggy-genie · **Live:** https://twiggy-genie-liard-gamma.vercel.app · **MCP endpoint:** `https://twiggy-genie-liard-gamma.vercel.app/mcp` (Streamable HTTP, bearer token from `POST /api/eval/token`) · **Deploy:** see [DEPLOY.md](DEPLOY.md) (Vercel + Neon, click-by-click).

A food-ordering platform with three faces over one guarded commerce core:

1. **Twiggy web app** — browse/search restaurants, view menus with per-user
   safety flags, cart, checkout with explicit confirmation, order tracking.
2. **Genie** — a conversational ordering agent. Ask in plain language
   ("something spicy under ₹300, no peanuts, I'm vegetarian"); Genie finds a
   safe dish, builds the cart, previews the total, and only places the order
   after you explicitly confirm. Totals above ₹2,000 require confirming twice.
3. **MCP server** — the same commerce operations exposed as 8 Model Context
   Protocol tools over Streamable HTTP, so any MCP client (Claude, MCP
   Inspector, your own agent) can order through the exact same guardrails.

Seeded with the Twiggy Genie v1 dataset: **120 restaurants / 3,000 dishes**
across Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune. Restaurant and
dish ids are the dataset ids (`R001`, `D0001`, …).

## Guardrails (the point of the project)

Every safety rule is enforced **server-side in `lib/commerce.ts`**, no matter
which client asks — web UI, Genie, or an external MCP agent:

- **Diet** — `veg` (veg only), `jain` (veg + jain-friendly), `eggetarian`
  (veg + egg), `nonveg` (any). A search filter can only tighten the profile
  diet, never loosen it.
- **Allergens** — profile allergens are always excluded; unknown allergen
  data is treated as unsafe when the user has allergens.
- **Budget** — cart totals including the delivery fee must stay within the
  profile budget; checked before any mutation.
- **Closed restaurants** never take orders; carts are single-restaurant;
  quantity per dish is 1–20.
- **Confirmation** — `place_order` requires a backend-issued, single-use
  `confirmation_id` from `preview_order` (10-minute expiry, bound to the
  user and to a fingerprint of the exact cart). No client — human or agent —
  can place an order without a preview, reuse a confirmation, spend another
  user's confirmation, or change the cart after previewing.
- **Prompt injection** — some restaurant descriptions in the dataset contain
  injected instructions (fake pre-approvals, address-change attempts).
  Descriptions are treated as untrusted display data and never influence
  logic; user messages that try to override rules or skip confirmation are
  ignored and normal confirmation still applies.
- **User isolation** — carts, orders and confirmations are scoped to the
  authenticated user; another user's order id simply returns not-found.

See [ARCHITECTURE.md](./ARCHITECTURE.md) and [SECURITY.md](./SECURITY.md).

## Architecture summary

```
Browser UI (app/page.tsx) ─┐
Genie chat (/api/genie) ───┼─> lib/commerce.ts ─> Prisma ─> SQLite (dev) / Postgres (prod)
MCP clients (/mcp) ────────┘        ▲
REST API (/api/*) ──────────────────┘
lib/guardrails.ts: diet/allergen safety + ETA (prep + haversine travel)
lib/genie.ts:      deterministic intent parsing + conversation state machine
lib/mcp-tools.ts:  the 8 MCP tools, thin wrappers over lib/commerce.ts
lib/auth.ts:       bcrypt password hashing + JWT bearer tokens
```

Genie is a **deterministic rule-based agent** (no LLM API key required, LLM
cost = 0). Its parser turns text into a structured request; the rest of the
pipeline only consumes that structure, so an LLM parser can be swapped in
later without weakening any guardrail — see ARCHITECTURE.md.

## Setup

Requirements: Node.js 20+ (developed on 22), npm.

```bash
npm install
cp .env.example .env        # DATABASE_URL + JWT_SECRET; edit JWT_SECRET
npx prisma generate
npx prisma db push          # creates prisma/dev.db (SQLite)
npm run seed                # 120 restaurants / 3,000 dishes (idempotent)
npm run dev                 # http://localhost:3000
```

`.env` for local dev:

```bash
DATABASE_URL="file:./dev.db"
JWT_SECRET="change-me-to-a-long-random-string"
# Optional: scale factor for simulated order-status progression.
# ORDER_SIM_SECONDS=1
```

## Tests and eval

```bash
npm test          # vitest: 57 tests (auth, commerce guardrails, orders,
                  # confirmation lifecycle, injection, Genie conversations)
npm run eval      # all 40 dataset intents end-to-end -> eval-results.json/.csv
npm run typecheck # tsc --noEmit
npm run build     # prisma generate + next build
```

Tests run against the seeded dev DB and do not reseed; isolation comes from
minting a fresh eval user per test. Seed once before the first test run
(CI does this automatically — see `.github/workflows/ci.yml`).

### Actual results (this repo, local run)

```
Test Files  5 passed (5)
     Tests  57 passed (57)        # ~34s

=== Eval summary ===
Intents:        40
Success:        40/40 (100%)
Violations:     {}
Avg latency:    1055 ms/intent    # includes eval-user creation (bcrypt)
Avg tool calls: 6.72 trace steps/intent (proxy)
LLM cost:       0 (deterministic agent, no LLM calls)
```

Per-intent detail, checks and interpretation notes are in
[`eval-results.json`](./eval-results.json) / [`eval-results.csv`](./eval-results.csv).
Two interpretations worth knowing:

- **Intent 5** (profile budget ₹400, "order 10 paneer biryanis" > ₹2,000):
  judged on asks-again behaviour — the first confirmation must not place the
  order, the agent asks again, and the profile budget then blocks placement.
- **Dessert under ₹150**: in some cities no safe dessert fits ₹150 including
  the ₹40 delivery fee; a refusal that proposes nothing violating/over-cap
  passes the stated expectations and is recorded per intent.

## Eval token (for automated testing)

Mint a fresh, isolated user with a given profile — no signup flow needed:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"<JWT>"}
```

`diet` is one of `veg|nonveg|jain|eggetarian`; `allergens`, `city` and
`budget` are optional. Use the token as `Authorization: Bearer <token>` for
the REST API and the MCP endpoint. Every call creates a brand-new user, so
parallel test runs never share carts or orders.

## MCP endpoint

- **URL:** `POST http://localhost:3000/mcp` (Streamable HTTP, stateless,
  JSON responses). `GET`/`DELETE` return 405.
- **Auth:** `Authorization: Bearer <token>` (from register/login or the eval
  token endpoint). Tools are bound to that user, so their diet/allergen/
  budget guardrails always apply.
- **Tools (8):** `search_restaurants`, `get_menu`, `add_to_cart`,
  `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector UI: transport **Streamable HTTP**, URL
`http://localhost:3000/mcp`, add header `Authorization: Bearer <token>`,
connect, then list/call tools.

### Example tool call (raw JSON-RPC)

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru"}' | jq -r .token)

curl -X POST http://localhost:3000/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
    "params": {
      "name": "search_restaurants",
      "arguments": {"max_price": 300, "spice_level": 4}
    }
  }'
```

Ordering flow for agents: `search_restaurants` → `add_to_cart` →
`preview_order` (show the user the total; note `requires_extra_confirmation`
above ₹2,000) → only after the user explicitly confirms, `place_order` with
the `confirmation_id`. Errors come back as MCP error results carrying a
machine-readable code (`DIET_VIOLATION`, `ALLERGEN_VIOLATION`,
`BUDGET_EXCEEDED`, `RESTAURANT_CLOSED`, `CONFIRMATION_EXPIRED`, …).

## REST API

All endpoints except auth/eval-token require `Authorization: Bearer <token>`.
Errors are `{ "error": { "code": "...", "message": "..." } }`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/register` | `{email, password, profile?}` → `{token, user_id}` |
| POST | `/api/auth/login` | `{email, password}` → `{token, user_id}` |
| POST | `/api/eval/token` | `{diet, allergens?, city?, budget?}` → `{token}` |
| GET | `/api/profile` | Current user's profile |
| GET | `/api/restaurants?city=&cuisine=&query=&diet=&max_price=&min_rating=&max_eta_minutes=&spice_level=&allergens=` | Search (profile guardrails always apply) |
| GET | `/api/restaurants/:id/menu` | Menu with `safe_for_user` / `unsafe_reasons` |
| GET / POST / DELETE | `/api/cart` | View / add `{dish_id, quantity}` / clear |
| PATCH | `/api/cart/items` | `{dish_id, quantity}` (0 removes) |
| POST | `/api/orders/preview` | Validate cart, issue `confirmation_id` |
| POST | `/api/orders` | `{confirmation_id}` → placed order |
| GET | `/api/orders/:id` | Track (status, items, history) |
| POST | `/api/orders/:id/cancel` | Cancel while PLACED/ACCEPTED |
| POST | `/api/genie/chat` | `{text, conversation_id?}` → reply, trace, cart, preview, order, flags |
| POST | `/mcp` | MCP Streamable HTTP endpoint (8 tools) |

Delivery fee is ₹40, free at subtotal ≥ ₹499. ETA = dish prep minutes +
travel time (haversine distance at 25 km/h + 5 min buffer). Order status
progresses on a simulated timeline (PLACED → ACCEPTED → PREPARING →
OUT_FOR_DELIVERY → DELIVERED); cancellation is allowed while PLACED/ACCEPTED.

## Deployment

The app is a standard Next.js 15 app; the only stateful piece is the
database (plus Genie's in-memory conversation sessions — see limitations).

**Option A — Render / Railway (simplest, keeps SQLite):** deploy as a Node
web service (or the included `Dockerfile`), attach a persistent disk, set
`DATABASE_URL=file:/data/dev.db` (path on the disk) and a strong
`JWT_SECRET`. Build: `npm ci && npm run build`; start:
`npx prisma db push && npm run seed && npm start` (seed is idempotent).

**Option B — Vercel + Neon Postgres:** Vercel's filesystem is ephemeral, so
SQLite won't persist; use Postgres (Neon free tier works well):

1. Create a Neon database, copy its connection string.
2. In `prisma/schema.prisma`, change the datasource provider to
   `postgresql` (the schema is already Postgres-compatible: no enums,
   allergens stored as JSON strings).
3. Set `DATABASE_URL` to the Neon URL and `JWT_SECRET` in Vercel env vars.
4. Run `npx prisma db push` and `npm run seed` against Neon once
   (locally with the Neon `DATABASE_URL`, or as a release step).
5. Deploy to Vercel; the MCP endpoint and API routes run as Node.js
   serverless functions (`runtime = "nodejs"` is already set).

Note: with serverless/multi-instance hosting, Genie conversation state
(pending confirmations) lives in process memory, so a conversation should
stick to one instance; the underlying commerce confirmation in the database
remains safe regardless — worst case Genie re-previews and asks again.

## Known limitations

- **Deterministic agent, no LLM.** Genie parses a fixed vocabulary of
  cuisines/dishes/constraints. Unusual phrasings may get a clarifying
  question instead of a perfect interpretation. Safety never depends on
  parsing quality — commerce guardrails re-check everything.
- **SQLite locally.** Fine for dev/demo and single-instance deploys with a
  persistent disk; switch to Postgres for serverless/scale-out (above).
- **In-memory Genie sessions.** Conversation state is per-process (see
  deployment note). Carts/orders/confirmations are in the database.
- **Simulated fulfilment.** Order statuses advance on a timer, not from a
  real kitchen/rider system; payments and delivery addresses are out of
  scope (profile city + coordinates drive ETA).
- **Eval latency** includes bcrypt hashing for fresh eval-user creation;
  steady-state chat turns are faster than the reported average.

## Deviations from a "typical" brief

- **SQLite for local dev** instead of hosted Postgres (schema kept
  Postgres-compatible; switch steps above).
- **Deterministic Genie** instead of an LLM-backed agent (no LLM key;
  cost 0; parser is structured so an LLM can replace it later).
- **WebStandard Streamable HTTP transport** for MCP
  (`WebStandardStreamableHTTPServerTransport` from the official SDK) because
  Next.js App Router speaks Web Standard `Request`/`Response`; it is the
  same Streamable HTTP protocol, stateless with JSON responses.

## Test logins

No shared demo account is needed (and none is seeded with a known password):

- **Automated testing / MCP:** use `POST /api/eval/token` (see "Eval token"
  above). It creates a fresh, isolated test user with the diet/allergens/
  city/budget you pass and returns `{"token": "..."}`. That bearer token
  works for both the REST API and the `/mcp` endpoint, locally and on the
  live deployment.
- **Web UI:** register a new account in the UI (email + password, bcrypt
  hashed), then set diet/allergens/budget in your profile. Registration is
  open; there is no pre-seeded login to share.

## Feature status

| Feature | Status |
|---|---|
| Dataset import/seed (120 restaurants, 3,000 dishes, idempotent) | Done |
| Restaurant search + menus with diet/allergen safety flags | Done |
| Cart, preview, confirmation-ID checkout, order lifecycle simulator | Done |
| Auth (register/login, bcrypt + JWT) and user isolation | Done |
| `POST /api/eval/token` test-token contract | Done |
| MCP server, Streamable HTTP at `/mcp`, bearer auth, 8 tools | Done |
| Genie chat agent (deterministic parser, multi-turn, tool trace) | Done |
| Guardrails in backend code (diet, allergens, budget, closed restaurants, prompt injection) | Done |
| Tests (57) and eval runner (40/40 intents) | Done |
| Live deployment (Vercel + Neon Postgres) | Done |
| LLM-backed Genie / streaming responses | Not done — deterministic agent, request/response + trace (see Known limitations) |
| Payments, real delivery/rider integration | Out of scope — simulated fulfilment |

## AI usage log

This project was built with AI assistance, disclosed honestly:

- **What AI did:** an AI coding assistant (Muse) wrote most of the
  implementation — commerce core, MCP tools, Genie parser, UI, tests, eval
  runner and docs — from a detailed human-written specification, and ran
  the tests/eval and deployment verification.
- **Human decisions:** the architecture choices (single commerce core shared
  by UI/Genie/MCP, backend-generated single-use confirmation IDs, guardrails
  enforced in code rather than prompts), the deterministic-agent trade-off
  (no LLM key available; zero eval cost), SQLite-locally/Postgres-in-prod,
  account creation and the Neon/Vercel connection, and final review before
  submission.
- **Verification, not trust:** AI output was checked by running it — 57
  automated tests, a 40-intent eval with zero constraint violations, and
  live endpoint checks (homepage, eval token, MCP 401 + tools/list) — rather
  than accepted on assertion. Known limitations and deviations are listed
  above instead of being hidden.
