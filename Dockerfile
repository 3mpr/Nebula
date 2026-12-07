# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build

WORKDIR /app

# Native dependencies (including sqlite3 and ttf2woff2) may need a compiler.
# Keep these tools out of the runtime image and pin pnpm to a version that
# understands the allowBuilds policy in pnpm-workspace.yaml.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates libssl-dev pkg-config python3 python3-setuptools \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.28.2 node-gyp@13.1.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ ./patches/
RUN --mount=type=cache,id=nebula-pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store

# Copy only build inputs, not local secrets, SQLite files or host dependencies.
COPY astro.config.ts svelte.config.js tailwind.config.ts tsconfig.json ./
COPY build/ ./build/
COPY public/ ./public/
COPY src/ ./src/
COPY server/ ./server/
COPY config.example.toml ./config.toml

# Optional build-time configuration: --secret id=nebula_config,src=config.toml.
# A secret mount keeps credentials out of image layers. Rebuild with --no-cache
# when changing build-time settings, since secret contents do not key the cache.
# Run both builds sequentially and retain only production dependencies afterward.
RUN --mount=type=secret,id=nebula_config,target=/app/config.toml \
    pnpm run build:server \
    && STATIC_BUILD=0 pnpm run build:client \
    && test -f server/server.js \
    && test -f dist/server/entry.mjs \
    && test -d dist/client \
    && pnpm prune --prod

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

COPY --from=build /app/package.json ./
# Preserve the production pnpm tree (including .pnpm) so its symlinks remain valid.
COPY --from=build /app/node_modules ./node_modules/
COPY --from=build /app/server/*.js ./server/
COPY --from=build /app/dist ./dist/
COPY database_assets/ ./database_assets/
COPY config.example.toml ./config.toml
COPY failed.html ./

# The app uses a fixed, cwd-relative SQLite path. Redirect just that file to
# persistent storage without mounting over the application or changing cwd
# (which would break relative masqr failed-page paths).
RUN mkdir -p /app/data \
    && touch /app/data/database.sqlite \
    && ln -s data/database.sqlite /app/database.sqlite \
    && chown -R node:node /app/data /app/database_assets

USER node
EXPOSE 8080

# Readiness includes optional marketplace initialization and bypasses SSR/masqr.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "const request = require('node:http').get({ host: '127.0.0.1', port: process.env.PORT || 8080, path: '/health/ready', timeout: 3000 }, response => { response.resume(); process.exitCode = response.statusCode === 200 ? 0 : 1; }); request.on('timeout', () => request.destroy(new Error('Healthcheck timed out'))); request.on('error', () => { process.exitCode = 1; });"]

CMD ["node", "server/server.js"]
