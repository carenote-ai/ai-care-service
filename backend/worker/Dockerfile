# 빌드 컨텍스트는 저장소 루트입니다 (compose.yaml이 context: . 로 부릅니다).
# 베이스 이미지는 태그와 다중 아키텍처 digest 로 고정(보안 #900 F8). 올릴 때 태그와 digest 를 함께 바꿈
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @ai-care/worker... build
RUN pnpm --filter @ai-care/worker deploy --prod /out

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ENV NODE_ENV=production
ENV DETECTION_CONFIG_PATH=/app/config/detection.yaml
# 베이스 OS 패키지를 빌드 때 최신 보안 패치로 올리고(#1082, 보안 F13), 실행에 쓰지 않는 npm·npx·corepack·yarn 을 지웁니다.
# 실행은 node dist/main.js 라 패키지 관리자가 필요 없고, 이미지 스캔 결과의 대부분이 npm 내장 부품이었습니다.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
# 보고서 PDF(#143)를 만드는 Chromium과 한글 글꼴
RUN apk add --no-cache chromium font-noto-cjk
ENV CHROMIUM_PATH=/usr/bin/chromium-browser
WORKDIR /app
COPY --from=build /out .
COPY --from=build /repo/config ./config
USER node
CMD ["node", "dist/main.js"]
