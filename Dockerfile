# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY ui ./ui
COPY src/quota/types.ts ./src/quota/types.ts
COPY scripts/build-ui.ts ./scripts/build-ui.ts
RUN node scripts/build-ui.ts

# Official multi-arch image: linux/amd64 and linux/arm64.
FROM metacubex/mihomo:v1.19.32@sha256:bac1a74de365ea59270ba134016762c6be05654d55246518de256113bd1c225e AS mihomo

FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
	SWITCHYARD_HOST=0.0.0.0 \
	SWITCHYARD_PORT=20128 \
	SWITCHYARD_DATA_DIR=/data \
	TZ=Asia/Baghdad
RUN apk add --no-cache tzdata \
	&& mkdir -p /data \
	&& chown node:node /data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
	&& rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
		/opt/yarn-v* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
		/usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY src ./src
COPY scripts/import-switchyard ./scripts/import-switchyard
COPY --from=build /app/ui/dist ./ui/dist
COPY --from=mihomo /mihomo /usr/local/bin/mihomo
COPY deploy/entrypoint.sh /usr/local/bin/switchyard-entrypoint
RUN chmod 755 /usr/local/bin/switchyard-entrypoint
USER node
EXPOSE 20128
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
	CMD wget -q -O /dev/null "http://127.0.0.1:${SWITCHYARD_PORT}/health" || exit 1
ENTRYPOINT ["/usr/local/bin/switchyard-entrypoint"]
