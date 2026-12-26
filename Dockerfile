# syntax=docker/dockerfile:1

# pnpm and every dependency, dev ones included: the TypeScript build and the migration runner (tsx) need them.
# HUSKY=0 skips installing git hooks, which have no place in an image.
FROM node:24-alpine AS deps
WORKDIR /app
ENV HUSKY=0
RUN npm install --global pnpm@11
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

# Only what the server needs at run time. No install scripts: no production dependency builds anything native.
FROM node:24-alpine AS prod-deps
WORKDIR /app
ENV HUSKY=0
RUN npm install --global pnpm@11
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# Migrations and seeds on their own, for running them by hand (the server image migrates by itself when it starts):
#   docker build --target migrate -t nframa-api-migrate .
#   docker run --rm --env-file .env nframa-api-migrate
FROM deps AS migrate
COPY knexfile.ts tsconfig.json ./
COPY src ./src
USER node
CMD ["pnpm", "migrate"]

# The server. Last, so a plain `docker build .` builds it.
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# apk upgrade picks up Alpine security fixes (busybox, ssl_client) newer than the base image's snapshot.
# The logger writes daily files under logs/; the server runs as the unprivileged node user. The server only needs
# node, so the npm and corepack bundled with the base image go: they are unused here and carry their own CVEs.
RUN apk upgrade --no-cache \
  && mkdir logs && chown node:node logs \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# The commit this image was built from, reported by /health and tagged on Sentry events. Set late so a new
# commit doesn't invalidate the cached layers above.
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" > /dev/null || exit 1
# Pending migrations first: if one fails, the server doesn't start. exec hands the process over to the server, so it gets
# the container's stop signal.
CMD ["sh", "-c", "node dist/database/migrate.js && exec node --import ./dist/instrument.js dist/index.js"]
