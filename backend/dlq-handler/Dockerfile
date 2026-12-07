# 빌드 컨텍스트는 저장소 루트입니다 (compose.yaml이 context: . 로 부릅니다).
FROM node:24-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @ai-care/dlq-handler... build
RUN pnpm --filter @ai-care/dlq-handler deploy --prod /out

FROM node:24-alpine
ENV NODE_ENV=production
ENV DETECTION_CONFIG_PATH=/app/config/detection.yaml
WORKDIR /app
COPY --from=build /out .
COPY --from=build /repo/config ./config
USER node
CMD ["node", "dist/main.js"]
