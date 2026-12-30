# syntax=docker/dockerfile:1
FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
COPY bin/prepare.js bin/prepare.js
RUN SWARM_SKIP_PREPARE=1 npm ci --no-audit --no-fund
COPY web ./web
RUN npm run build

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
COPY bin/prepare.js bin/prepare.js
RUN SWARM_SKIP_PREPARE=1 npm ci --omit=dev --workspace=@swarm-dashboard/server --include-workspace-root --no-audit --no-fund

FROM node:22-alpine
RUN apk add --no-cache git github-cli bash curl ca-certificates openssh-client
ENV NODE_ENV=production PORT=3000 SWARM_DATA_DIR=/data HOME=/data/home PATH="/data/bin:${PATH}"
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY bin ./bin
COPY --from=web /app/web/dist ./web/dist
RUN mkdir -p /data /data/home /data/bin /data/repos && chown -R node:node /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
ENTRYPOINT ["node", "bin/docker-entrypoint.js"]
CMD ["node", "server/index.js"]
