# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY ui ./ui
COPY scripts/build-ui.ts ./scripts/build-ui.ts
RUN node scripts/build-ui.ts

FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=20128 \
	DATA_DIR=/data \
	TZ=Asia/Baghdad
RUN apk add --no-cache tzdata
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts/import ./scripts/import
COPY --from=build /app/dist/ui ./dist/ui
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 20128
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
	CMD wget -q -O /dev/null --header="Host: localhost" "http://127.0.0.1:${PORT}/api/overview" || exit 1
CMD ["node", "src/main.ts"]
