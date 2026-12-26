# Deploy — Vercel + Neon (exact steps)

Repo: https://github.com/DxTTU/twiggy-genie (public, branch `main`)

The build is deploy-ready: `vercel-build` auto-selects the Postgres Prisma
provider when `DATABASE_URL` is a Postgres URL, runs `prisma db push`,
seeds the dataset (idempotent), then builds Next.js. No code edits needed.

## 1. Neon (database, ~2 min)
1. Go to https://neon.tech → sign up / log in (GitHub login is fastest).
2. Create a project (any name, e.g. `twiggy-genie`; region closest to India).
3. On the project dashboard, copy the **connection string**
   (looks like `postgresql://user:pass@ep-....aws.neon.tech/neondb?sslmode=require`).
   Prefer the **direct / unpooled** string if offered a choice.
4. Keep it private — paste it only into Vercel env vars, never into chat/repo.

## 2. Vercel (app, ~3 min)
1. Go to https://vercel.com → log in with GitHub.
2. **Add New → Project** → import `DxTTU/twiggy-genie`.
3. Framework preset: Next.js (auto-detected). Root directory: `./`.
4. Before deploying, add **Environment Variables**:
   - `DATABASE_URL` = the Neon connection string from step 1.
   - `JWT_SECRET` = any long random string (32+ chars).
5. Click **Deploy**. First build runs db push + seed, so it takes a bit longer.

## 3. Verify live
Replace `<app>` with your Vercel URL:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://<app>.vercel.app/
TOKEN=$(curl -s -X POST https://<app>.vercel.app/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | jq -r .token)
curl -s -X POST https://<app>.vercel.app/mcp \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # expect 8 tools
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://<app>.vercel.app/mcp \
  -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'  # expect 401
```

Then submit the repo URL + live URL for AccioJob Round 2.
