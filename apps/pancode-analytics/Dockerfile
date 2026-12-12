# Build context: repository root (docker build -f apps/pancode-analytics/Dockerfile .)
ARG NODE_IMAGE=node:24-slim
FROM ${NODE_IMAGE}

WORKDIR /app

COPY src/core/product-analytics.ts ./src/core/product-analytics.ts
COPY apps/pancode-analytics/collector.ts apps/pancode-analytics/server.mjs ./apps/pancode-analytics/

RUN printf '{"type":"module"}\n' > /app/package.json \
	&& mkdir -p /data \
	&& chown node:node /data

VOLUME ["/data"]

ENV DB_PATH=/data/analytics.sqlite

USER node

# Local prototype: use --network host on Linux to reach the loopback-only listener.
CMD ["node", "/app/apps/pancode-analytics/server.mjs"]
