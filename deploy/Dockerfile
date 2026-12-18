# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
# util-linux provides `flock` for single-instance locking on /data/orcaster.lock.
RUN apt-get update && apt-get install -y --no-install-recommends util-linux ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config.example.yaml ./
RUN mkdir -p /data && chown node:node /data
USER node
# Keep HOME and XDG dirs inside writable /data so read_only: true works with paired CLI tools.
ENV NODE_ENV=production \
    ORCASTER_CONFIG=/app/config.yaml \
    ORCASTER_DATA_DIR=/data \
    HOME=/data/home \
    XDG_CONFIG_HOME=/data/xdg/config \
    XDG_DATA_HOME=/data/xdg/data
ENTRYPOINT ["sh", "-c", "mkdir -p /data/home /data/xdg/config /data/xdg/data && exec flock -n /data/orcaster.lock node dist/index.js"]
