// Select Prisma datasource provider from DATABASE_URL at build time.
// Local dev uses SQLite (file:...); production (Vercel + Neon) uses Postgres.
// Prisma requires a literal provider, so rewrite schema.prisma in place —
// on Vercel this happens in the ephemeral build container only.
import { readFileSync, writeFileSync } from "node:fs";

const url = process.env.DATABASE_URL ?? "";
const provider = url.startsWith("postgres") ? "postgresql" : "sqlite";
const path = new URL("../prisma/schema.prisma", import.meta.url);
const schema = readFileSync(path, "utf8");
const next = schema.replace(/provider\s*=\s*"(sqlite|postgresql)"/, `provider = "${provider}"`);
if (next !== schema) writeFileSync(path, next);
console.log(`[select-db-provider] DATABASE_URL scheme -> provider=${provider}`);
