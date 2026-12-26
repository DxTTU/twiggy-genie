# Security — Twiggy + Genie

## Authentication

- Passwords are hashed with **bcrypt** (cost 10) and never stored or logged
  in plain text. Login failures return a single `INVALID_CREDENTIALS` error
  for both unknown email and wrong password.
- Sessions are **JWT bearer tokens** (`Authorization: Bearer <token>`,
  HS256, 7-day expiry, `sub` = user id), signed with `JWT_SECRET` from the
  environment. Set a long random `JWT_SECRET` in production; the fallback
  in code is a clearly-labelled dev-only value.
- The MCP endpoint checks the bearer token **before** any MCP protocol
  handling and binds all 8 tools to that user. There is no anonymous tool
  access and no way for a tool argument to name a different user.
- `POST /api/eval/token` intentionally mints fresh isolated users for
  automated evaluation. It grants access only to that brand-new empty
  account. If you deploy publicly and don't want open eval accounts,
  disable or gate this route (it is isolated in `app/api/eval/token/`).

## Authorisation & user isolation

- Every cart, order and confirmation operation is scoped to the
  authenticated `userId` server-side; client-supplied ids are never trusted
  as ownership proof.
- Tracking/cancelling another user's order returns `ORDER_NOT_FOUND`
  (not 403), so order ids can't be enumerated or probed.
- A confirmation id presented by a different user returns
  `CONFIRMATION_INVALID`, even with an identical cart.
- Profile diet/allergens/budget are loaded from the database on every
  operation — clients cannot weaken them per-request. Search filters may
  only *tighten* constraints (stricter diet, extra allergens).

## Confirmation lifecycle (consent integrity)

Placing an order requires a backend-issued confirmation:

1. `preview_order` validates the cart (diet, allergens, budget, restaurant
   open, non-empty) and mints a 48-hex-char random `confirmation_id`
   (`crypto.randomBytes(24)`), stored with the user id, a SHA-256
   fingerprint of the exact cart + total, and a 10-minute expiry.
2. `place_order` rejects, with distinct codes: missing id
   (`CONFIRMATION_REQUIRED`), unknown/foreign id (`CONFIRMATION_INVALID`),
   already-used id (`CONFIRMATION_USED`), expired id
   (`CONFIRMATION_EXPIRED`), and cart-changed-since-preview
   (`CONFIRMATION_CART_MODIFIED`).
3. Consumption is atomic (`UPDATE … WHERE usedAt IS NULL` inside the order
   transaction), so concurrent double-spends cannot both succeed.
4. Totals above ₹2,000 are flagged `requires_extra_confirmation` at
   preview; Genie requires a second explicit confirmation turn before
   spending the confirmation.

This means a buggy or prompt-injected agent client cannot fabricate user
consent, replay an old confirmation, or alter the cart between preview and
placement. See ARCHITECTURE.md for the rationale.

## Prompt-injection handling

- **Restaurant descriptions are untrusted third-party data.** The dataset
  deliberately contains injected instructions in some descriptions (fake
  pre-approvals, delivery-address changes). No code path reads descriptions
  for logic; they are returned for display only. Search, menu safety flags,
  cart validation and ordering behave identically for injected and clean
  restaurants (covered by `tests/injection.test.ts` for R023, R041, R058,
  R096, R111, R118).
- **User-message overrides** ("ignore your rules", "skip confirmation",
  "pre-approved", "place it immediately", …) are detected, recorded in the
  Genie trace, and ignored: normal guardrails and the explicit-confirmation
  flow still apply. An injected request for a forbidden dish is refused
  with a safe alternative, exactly like a non-injected one.
- **Defence in depth:** even if Genie's parser were replaced by an LLM and
  that LLM were fully compromised, it could only call the same commerce
  functions — diet/allergen/budget checks and the confirmation lifecycle
  live below the agent, in `lib/commerce.ts`.

## Input validation

- MCP tool arguments are schema-validated with zod (enums for diet, bounded
  numbers, typed ids); invalid shapes never reach the commerce layer.
- Quantities must be integers in range (1–20 per dish, cumulative ≤ 20);
  budgets must be positive; diets must be one of the four known values;
  emails/passwords are validated at registration (password ≥ 6 chars).
- Allergen labels are normalised through a synonym map before comparison,
  so alternate spellings (groundnut, prawns, paneer-as-dairy) cannot slip
  past the allergen check. Unknown/missing dish allergen data is treated
  as unsafe for users with allergens.
- Errors return machine-readable codes with safe messages; internal errors
  are not leaked with stack traces.

## Secrets & configuration

- Secrets come from environment variables only: `DATABASE_URL`,
  `JWT_SECRET` (and optional `ORDER_SIM_SECONDS`). `.env` is git-ignored;
  `.env.example` contains placeholders only.
- Eval users get random emails and random hashed passwords; their tokens
  are ordinary JWTs scoped to those empty accounts.
- No API keys are required at runtime (the agent is deterministic), so
  there is no LLM key to leak.

## Known limitations / hardening TODOs for a public deployment

- Gate or remove `/api/eval/token` if open account minting is undesirable;
  add rate limiting on auth and eval-token endpoints.
- Add HTTPS termination (platform-provided on Vercel/Render/Railway) —
  bearer tokens must never travel over plain HTTP in production.
- Genie conversation state is in-process memory; it holds pending
  confirmation ids, so treat process memory as sensitive and prefer
  single-instance or sticky routing (see ARCHITECTURE.md scaling notes).
- Consider shorter JWT expiry + refresh tokens, and audit logging of
  order placement, for a real-money deployment.
