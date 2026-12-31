FROM node:lts-bookworm-slim AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
COPY gateway/package.json ./gateway/
COPY generator/package.json ./generator/
RUN npm ci --workspace frontend
COPY frontend/ ./frontend/
COPY gateway/config/ ./gateway/config/
RUN npm run build

FROM node:lts-bookworm-slim AS gateway-dependencies
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
COPY gateway/package.json ./gateway/
COPY generator/package.json ./generator/
RUN npm ci --workspace gateway --omit=dev
COPY gateway/ ./gateway/
COPY generator/package.json generator/index.ts generator/connections.ts ./generator/

FROM oven/bun:latest
RUN mkdir -p /data/metrics && chown bun:bun /data/metrics
WORKDIR /app
COPY --from=gateway-dependencies /app/node_modules ./node_modules
COPY --from=gateway-dependencies /app/gateway ./gateway
COPY --from=gateway-dependencies /app/generator ./generator
COPY --from=frontend-build /app/gateway/public ./gateway/public
USER bun
CMD ["bun", "--smol", "gateway/server.ts"]
