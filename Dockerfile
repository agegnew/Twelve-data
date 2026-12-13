# Trace: one container serving the built web app and the API from the same origin.
# Everything is built inside Linux so no Windows-built native binding (better-sqlite3) ever reaches the image.

FROM node:24-bookworm-slim AS base
WORKDIR /app
# Toolchain only for compiling better-sqlite3 if no prebuilt binary matches; never shipped in the final image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/engine/package.json packages/engine/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

FROM base AS build
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
COPY scripts/precompress.mjs scripts/precompress.mjs
RUN npm run build -w apps/web && npm run build -w apps/api

FROM base AS prod-deps
# Runtime dependencies of the API only (the web app is static files).
RUN npm ci --omit=dev --no-audit --no-fund -w apps/api --include-workspace-root=false \
 && mkdir -p apps/api/node_modules

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TRACE_HOST=0.0.0.0 \
    TRACE_PORT=3000 \
    TRACE_DATABASE_PATH=/data/trace.sqlite \
    TRACE_WEB_DIST=/app/apps/web/dist
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
# npm may nest a dependency under the workspace (better-sqlite3 is today), so copy that folder too.
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps /app/package.json ./package.json
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/server.mjs"]
