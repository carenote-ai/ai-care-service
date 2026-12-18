# 빌드 컨텍스트는 저장소 루트입니다 (compose.yaml이 context: . 로 부릅니다).
# 베이스 이미지는 태그와 다중 아키텍처 digest 로 고정(보안 #900 F8). 올릴 때 태그와 digest 를 함께 바꿈
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @ai-care/dlq-handler... build
RUN pnpm --filter @ai-care/dlq-handler deploy --prod /out

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
ENV DETECTION_CONFIG_PATH=/app/config/detection.yaml
WORKDIR /app
COPY --from=build /out .
COPY --from=build /repo/config ./config
USER node
CMD ["node", "dist/main.js"]
