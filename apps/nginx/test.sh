#!/usr/bin/env bash
# FE 이미지 시험(#226 완료 조건). 실제 버킷은 부르지 않고, 가짜 HTTPS 대상(fake-bucket.test)을 띄워 확인합니다.
# 사용: apps/nginx/test.sh [이미지]   (이미지를 주지 않으면 apps/Dockerfile 로 ai-care/fe:test 를 빌드)
set -euo pipefail
cd "$(dirname "$0")/../.."
IMG=${1:-}
if [[ -z "$IMG" ]]; then IMG=ai-care/fe:test; docker build -q -f apps/Dockerfile -t "$IMG" . >/dev/null; fi

T=$(mktemp -d); NET=fe-test-$$
cleanup() { docker rm -f fe-$$ fe-empty-$$ fake-$$ >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; rm -rf "$T"; }
trap cleanup EXIT

# 시험용 CA와 fake-bucket.test 인증서
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fe-test-ca -keyout "$T/ca.key" -out "$T/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=fake-bucket.test -keyout "$T/srv.key" -out "$T/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:fake-bucket.test\n' > "$T/ext"
openssl x509 -req -in "$T/srv.csr" -CA "$T/ca.crt" -CAkey "$T/ca.key" -CAcreateserial -days 1 -extfile "$T/ext" -out "$T/srv.crt" 2>/dev/null
docker run --rm --entrypoint cat "$IMG" /etc/ssl/certs/ca-certificates.crt > "$T/bundle.crt"
cat "$T/ca.crt" >> "$T/bundle.crt"
chmod 644 "$T"/*

# 가짜 버킷: 받은 요청의 경로·Host·Authorization·Cookie 를 본문으로 돌려줍니다.
cat > "$T/fake.conf" <<'CONF'
server {
    listen 443 ssl;
    ssl_certificate /t/srv.crt;
    ssl_certificate_key /t/srv.key;
    location / { default_type text/plain; return 200 "uri=$request_uri host=$host auth=[$http_authorization] cookie=[$http_cookie]"; }
}
CONF
docker network create "$NET" >/dev/null
docker run -d --name fake-$$ --network "$NET" --network-alias fake-bucket.test \
  -v "$T:/t:ro" -v "$T/fake.conf:/etc/nginx/conf.d/default.conf:ro" nginx:alpine >/dev/null

run_fe() { # 이름 버킷주소
  docker run -d --name "$1" --network "$NET" --read-only --user 101:101 --tmpfs /tmp \
    -e APK_BUCKET_HOST="$2" -v "$T/bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro" \
    -p 127.0.0.1::8080 "$IMG" >/dev/null
  docker port "$1" 8080 | head -1
}
A=$(run_fe fe-$$ fake-bucket.test)
E=$(run_fe fe-empty-$$ "")
for u in "$A" "$E"; do
  for _ in $(seq 30); do curl -fs "http://$u/healthz" >/dev/null && break; sleep 0.5; done
done

fail=0
check() { # 설명 기대값 실제값
  if [[ "$3" == "$2" ]]; then echo "통과: $1"; else echo "실패: $1 (기대 '$2', 실제 '$3')"; fail=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

check "/healthz 200" 200 "$(code "http://$A/healthz")"
check "Pod IP 같은 모르는 호스트도 /healthz 200" 200 "$(code -H 'Host: 10.0.0.1' "http://$A/healthz")"
check "care-app 없는 경로는 index.html" 200 "$(code -H 'Host: carenote-ai.cloud' "http://$A/no/such/page")"
care=$(curl -s -H 'Host: carenote-ai.cloud' "http://$A/" | grep -o '<title>[^<]*</title>')
admin=$(curl -s -H 'Host: admin.carenote-ai.cloud' "http://$A/" | grep -o '<title>[^<]*</title>')
check "care-app과 admin-web이 서로 다른 화면" yes "$([[ -n "$care" && -n "$admin" && "$care" != "$admin" ]] && echo yes || echo "$care|$admin")"
check "index.html 캐시 안 함" no-cache "$(curl -sI -H 'Host: carenote-ai.cloud' "http://$A/" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')"
asset=$(curl -s -H 'Host: carenote-ai.cloud' "http://$A/" | grep -o 'assets/[^"]*\.js' | head -1)
check "해시 붙은 파일은 길게 캐시" "public, max-age=31536000, immutable" "$(curl -sI -H 'Host: carenote-ai.cloud' "http://$A/$asset" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')"
check "없는 assets 파일은 404" 404 "$(code -H 'Host: carenote-ai.cloud' "http://$A/assets/nope.js")"

body=$(curl -s -H 'Host: carenote-ai.cloud' -H 'Authorization: Bearer secret' -H 'Cookie: sid=secret' "http://$A/download/care-app/latest.apk")
check "/download/ → 버킷 같은 경로, Host는 버킷 주소, Authorization·Cookie 없음" \
  "uri=/care-app/latest.apk host=fake-bucket.test auth=[] cookie=[]" "$body"
check "detect-app/ 도 넘김" 200 "$(code -H 'Host: carenote-ai.cloud' "http://$A/download/detect-app/v1.apk")"
check "HEAD 허용" 200 "$(code -I -H 'Host: carenote-ai.cloud' "http://$A/download/care-app/latest.apk")"
check "/download/care-app/x.txt 404" 404 "$(code -H 'Host: carenote-ai.cloud' "http://$A/download/care-app/x.txt")"
check "/download/other/a.apk 404" 404 "$(code -H 'Host: carenote-ai.cloud' "http://$A/download/other/a.apk")"
check "POST 405" 405 "$(code -X POST -H 'Host: carenote-ai.cloud' "http://$A/download/care-app/latest.apk")"
check "admin 호스트의 /download/ 는 버킷으로 안 감" no "$(curl -s -H 'Host: admin.carenote-ai.cloud' "http://$A/download/care-app/latest.apk" | grep -q '^uri=' && echo yes || echo no)"
check "모르는 호스트의 /download/ 는 404" 404 "$(code -H 'Host: evil.example' "http://$A/download/care-app/latest.apk")"
check "Server 헤더에 버전 없음" nginx "$(curl -sI "http://$A/healthz" | tr -d '\r' | awk -F': ' 'tolower($1)=="server"{print $2}')"

check "APK_BUCKET_HOST 비어도 뜸" 200 "$(code "http://$E/healthz")"
check "APK_BUCKET_HOST 비면 /download/ 404" 404 "$(code -H 'Host: carenote-ai.cloud' "http://$E/download/care-app/latest.apk")"

# 인증서가 맞지 않는 대상은 거부(proxy_ssl_verify)
docker rm -f fe-$$ >/dev/null
docker run -d --name fe-$$ --network "$NET" --read-only --user 101:101 --tmpfs /tmp \
  -e APK_BUCKET_HOST=fake-bucket.test -p 127.0.0.1::8080 "$IMG" >/dev/null
A=$(docker port fe-$$ 8080 | head -1)
for _ in $(seq 30); do curl -fs "http://$A/healthz" >/dev/null && break; sleep 0.5; done
check "신뢰하지 않는 인증서면 넘기지 않음" 502 "$(code -H 'Host: carenote-ai.cloud' "http://$A/download/care-app/latest.apk")"

exit $fail
