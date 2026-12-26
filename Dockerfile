# Stage 1: Build & Dependencies
# Nothing in the output depends on the processor, so this runs on the builder's own one, without emulation.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY tsconfig*.json ./

COPY src/ ./src/
COPY public/ ./public/
COPY scripts/build-assets.mjs ./scripts/

RUN npm run build && npm prune --omit=dev

# Stage 2: Minimal Production Runtime
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner

WORKDIR /app

# dumb-init for PID 1 signals; bash, procps, iproute2 for live-troubleshoot.sh
# apk upgrade applies Alpine security fixes published after the base image was built.
# The server only needs `node`: npm, npx, Yarn and Corepack are removed, along with the CVEs their
# bundled dependencies carry (npm's cross-spawn, for one) and the ability to install code at runtime.
RUN apk upgrade --no-cache && apk add --no-cache dumb-init bash procps iproute2 \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production
ENV PORT=4000
ENV HOST=0.0.0.0

COPY --chown=node:node --from=builder /app/package*.json ./
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node --from=builder /app/public ./public
COPY --chown=node:node src/scripts ./src/scripts

USER node

EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider "http://127.0.0.1:${PORT}/api/v1/health" || exit 1

ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "dist/server.js"]
