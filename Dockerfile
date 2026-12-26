# Simple single-container image (SQLite). For production scale-out use
# Postgres instead — see README "Deployment".
FROM node:22-slim

# Prisma needs OpenSSL at runtime.
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV DATABASE_URL="file:/app/prisma/dev.db"
# Override JWT_SECRET at runtime: docker run -e JWT_SECRET=...
ENV JWT_SECRET="change-me-in-production"

RUN npx prisma generate && npm run build

EXPOSE 3000

# db push + seed are idempotent, so this is safe on restart.
CMD ["sh", "-c", "npx prisma db push && npm run seed && npm start"]
