# FE 이미지(#226): care-app과 admin-web 화면을 nginx 하나로 내보내고, /download/ 로 온 APK 요청을 버킷으로 넘깁니다.
# 빌드 컨텍스트는 저장소 루트입니다(backend/api/Dockerfile과 같음). 실행: 포트 8080, 사용자 101, 쓰기는 /tmp 만.
# 베이스 이미지는 태그와 다중 아키텍처 digest 로 고정(보안 #900 F8). 올릴 때 태그와 digest 를 함께 바꿈
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter "@ai-care/care-app..." --filter "@ai-care/admin-web..." build

FROM nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
# APK_BUCKET_HOST: 버킷 주소(배포에서 넣음). 비어 있으면 /download/ 는 404.
# 시작할 때 이미지의 envsubst가 templates/nginx/fe.conf.template 을 /tmp/nginx/fe.conf 로 만듭니다(읽기 전용 파일 시스템 대응).
# NGINX_LOCAL_RESOLVERS 는 컨테이너의 /etc/resolv.conf 에서 읽습니다(S3 IP가 바뀌어 요청 때마다 이름을 찾음).
ENV APK_BUCKET_HOST="" \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    NGINX_ENVSUBST_OUTPUT_DIR=/tmp \
    NGINX_ENVSUBST_FILTER="^(APK_BUCKET_HOST|NGINX_LOCAL_RESOLVERS)$"
# 베이스 이미지의 OS 패키지 취약점(ECR 스캔 CRITICAL·HIGH)을 빌드 때 최신 보안 패치로 올립니다.
# 버전은 고정하지 않습니다(Alpine 저장소는 최신 버전만 남겨 고정하면 빌드가 깨짐). curl 은 쓰지 않아 지웁니다.
USER root
RUN apk upgrade --no-cache && apk del --no-cache curl
COPY apps/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY apps/nginx/spa.conf /etc/nginx/snippets/spa.conf
COPY apps/nginx/fe.conf.template /etc/nginx/templates/nginx/fe.conf.template
COPY --from=build /repo/apps/care-app/dist /usr/share/nginx/care-app
COPY --from=build /repo/apps/admin-web/dist /usr/share/nginx/admin-web
USER 101
