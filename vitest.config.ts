import fs from "fs";
import path from "path";
import { defineConfig } from "vitest/config";

// Tests run against the already-seeded dev database (prisma/dev.db) and do
// NOT reseed. Isolation comes from minting a fresh eval user per test via
// createEvalUser(), so tests never share carts/orders/confirmations.
// Run `npm run seed` once before the first test run (CI does this).
//
// Next.js loads .env automatically; vitest does not, so load it here
// (config is evaluated before any test file imports lib/db.ts).
const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}
process.env.DATABASE_URL ??= "file:./dev.db";
process.env.JWT_SECRET ??= "test-only-secret";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Single fork: tests share one SQLite file; serial execution avoids
    // "database is locked" flakes and keeps results deterministic.
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
  },
});
