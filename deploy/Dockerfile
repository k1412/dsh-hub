# syntax=docker/dockerfile:1.7

FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.17.1 --activate

COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

COPY scripts/build.mjs ./scripts/build.mjs
COPY src ./src
COPY public ./public
RUN pnpm run build

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV DSH_HUB_HOST=0.0.0.0

RUN addgroup -g 10001 -S dshhub && adduser -u 10001 -S -G dshhub -H -D dshhub

COPY --from=builder --chown=10001:10001 /app/dist/server.mjs ./dist/server.mjs
COPY --from=builder --chown=10001:10001 /app/dist/public ./dist/public

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const fs = require('node:fs'); const http = require('node:http'); const hostRaw = (process.env.DSH_HUB_HOST || '').trim(); const isWildcard = !hostRaw || hostRaw === '0.0.0.0' || hostRaw === '::' || hostRaw === '[::]'; const host = isWildcard ? '127.0.0.1' : hostRaw.replace(/^\[|\]$/g, ''); const port = Number(process.env.PORT || 8080); const headerName = (process.env.DSH_HUB_ORIGIN_SECRET_HEADER || 'x-dsh-origin-secret').trim().toLowerCase(); let secret = process.env.DSH_HUB_ORIGIN_SECRET; if (secret === undefined && process.env.DSH_HUB_AUTH_FILE) { secret = JSON.parse(fs.readFileSync(process.env.DSH_HUB_AUTH_FILE, 'utf8')).originSecret; } const headers = {}; if (secret !== undefined) headers[headerName] = secret; const isLoopback = host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host); if (!isLoopback && process.env.DSH_HUB_PUBLIC_URL) { headers.host = new URL(process.env.DSH_HUB_PUBLIC_URL).host; } const req = http.request({ host, port, path: '/healthz', headers, timeout: 4000 }, res => process.exit(res.statusCode === 200 ? 0 : 1)); req.on('error', () => process.exit(1)); req.on('timeout', () => { req.destroy(); process.exit(1); }); req.end();"

CMD ["node", "/app/dist/server.mjs"]
