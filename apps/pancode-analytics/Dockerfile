# Build context: repository root (docker build -f apps/pancode-analytics/Dockerfile .)
FROM node:24-slim

WORKDIR /app

COPY --chown=node:node src/core/product-analytics.ts ./src/core/product-analytics.ts
COPY --chown=node:node apps/pancode-analytics/collector.mjs apps/pancode-analytics/server.mjs ./apps/pancode-analytics/

RUN printf '{"type":"module"}\n' > /app/package.json \
	&& mkdir -p /data \
	&& chown -R node:node /app /data

VOLUME ["/data"]

ENV HOST=127.0.0.1 \
	PORT=8787 \
	DB_PATH=/data/analytics.sqlite

USER node

EXPOSE 8787

CMD ["node", "/app/apps/pancode-analytics/server.mjs"]
