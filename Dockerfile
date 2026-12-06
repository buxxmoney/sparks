# Sparks API server (apps/server) — container image for Railway/Render/Fly.
#
# Plain Node base image. PDFs (bill-check and billing reports) are rendered with
# pdfmake in pure JavaScript, so no browser is needed — this used to be the ~2 GB
# Playwright image only so Chromium could print two documents. Also installs
# poppler-utils so invoice parsing can use the fast pdftotext path (it falls back
# to sending the PDF to Claude vision without it). tsx runs the TypeScript
# entrypoint directly — no build step.
FROM node:22-bookworm-slim

# pdftotext for the fast invoice text-extraction path.
RUN apt-get update \
  && apt-get install -y --no-install-recommends poppler-utils \
  && rm -rf /var/lib/apt/lists/*

# Bun for the workspace install (matches bun.lock). The base image already has Node.
RUN npm install -g bun@1.3.14

WORKDIR /app

# Install deps. Copy the whole repo (node_modules/.env excluded via .dockerignore),
# then a single workspace install resolves @sparks/db, @sparks/api, etc.
COPY . .
RUN bun install

ENV NODE_ENV=production
# Railway/Render inject PORT; the server reads process.env.PORT (default 3001).
EXPOSE 3001

# Run the TS entrypoint via tsx (same as dev), on Node.
CMD ["npx", "tsx", "apps/server/src/index.ts"]
