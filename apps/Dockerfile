# FE 이미지(#226): care-app과 admin-web 화면을 nginx 하나로 내보내고, /download/ 로 온 APK 요청을 버킷으로 넘깁니다.
# 빌드 컨텍스트는 저장소 루트입니다(backend/api/Dockerfile과 같음). 실행: 포트 8080, 사용자 101, 쓰기는 /tmp 만.
# 베이스 이미지는 태그와 다중 아키텍처 digest 로 고정(보안 #900 F8). 올릴 때 태그와 digest 를 함께 바꿈
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter "@ai-care/care-app..." --filter "@ai-care/admin-web..." build

# 실행 단계: 공식 nginx stable(1.30.9). nginxinc/nginx-unprivileged 는 1.30.6(10/19) 뒤로 새 판이 없어 바꿈(#1082, 보안 F13).
# unprivileged 이미지가 하던 일(사용자 101, pid·임시 파일 /tmp, user 지시어 삭제, /etc/nginx·캐시 쓰기 권한)을 아래 RUN 에서 같게 합니다.
FROM nginx:1.30.9-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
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
RUN apk upgrade --no-cache && apk del --no-cache curl \
 && sed -i '/^user /d; s,^pid .*,pid /tmp/nginx.pid;,' /etc/nginx/nginx.conf \
 && sed -i '/^http {/a \    proxy_temp_path /tmp/proxy_temp;\n    client_body_temp_path /tmp/client_temp;\n    fastcgi_temp_path /tmp/fastcgi_temp;\n    uwsgi_temp_path /tmp/uwsgi_temp;\n    scgi_temp_path /tmp/scgi_temp;' /etc/nginx/nginx.conf \
 && chown -R 101:0 /var/cache/nginx /etc/nginx && chmod -R g+w /var/cache/nginx /etc/nginx
EXPOSE 8080
COPY apps/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY apps/nginx/spa.conf /etc/nginx/snippets/spa.conf
COPY apps/nginx/fe.conf.template /etc/nginx/templates/nginx/fe.conf.template
COPY --from=build /repo/apps/care-app/dist /usr/share/nginx/care-app
COPY --from=build /repo/apps/admin-web/dist /usr/share/nginx/admin-web
USER 101
