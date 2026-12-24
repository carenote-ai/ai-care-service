#!/usr/bin/env bash
# 부하 시험 도구를 로컬 Docker 에서 확인한다. 정확성 확인용이고, 여기서 나온 속도는 발표에 쓰지 않는다.
#   infra/loadtest/local.sh up                     띄우기(워커 2개. 이미지 ai-care-worker:loadtest, ai-care-api:loadtest 가 있어야 함)
#   infra/loadtest/local.sh run --falls 10         시험 한 번(driver.mjs 옵션 그대로)
#   infra/loadtest/local.sh down                   모두 지우기(이름이 $P- 로 시작하는 컨테이너와 $P 네트워크만)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
P=${P:-lt} # 컨테이너와 네트워크 이름 앞부분. 다르게 주면 여러 벌을 동시에 띄움
WORK=${WORK:-${TMPDIR:-/tmp}/ai-care-loadtest-$P}
Q=http://lt-sqs:9324/000000000000
ENVS=(-e DB_URL=postgres://loadtest:local@lt-db:5432/loadtest -e SQS_ENDPOINT=http://lt-sqs:9324 -e AWS_REGION=elasticmq -e AWS_ACCESS_KEY_ID=x -e AWS_SECRET_ACCESS_KEY=x
  -e SQS_EMERGENCY_QUEUE_URL=$Q/ai-care-loadtest-emergency -e SQS_EMERGENCY_DLQ_URL=$Q/ai-care-loadtest-emergency-dlq)
down() { docker ps -aq --filter "name=^$P-" | xargs docker rm -fv >/dev/null 2>&1 || true; docker network rm "$P" >/dev/null 2>&1 || true; }

case "${1:-}" in
  up)
    down
    "$HERE/make-certs.sh" "$WORK"
    cat > "$WORK/elasticmq.conf" <<'C'
include classpath("application.conf")
node-address { host = lt-sqs }
queues {
  ai-care-loadtest-emergency { defaultVisibilityTimeout = 30 seconds, deadLettersQueue { name = "ai-care-loadtest-emergency-dlq", maxReceiveCount = 3 } }
  ai-care-loadtest-emergency-dlq { defaultVisibilityTimeout = 300 seconds }
}
C
    docker network create "$P" >/dev/null
    docker run -d --name "$P-db" --network "$P" --network-alias lt-db -e POSTGRES_PASSWORD=local -v "$HERE:/lt:ro" -v "$HERE/../local/init-db.sql:/docker-entrypoint-initdb.d/init-db.sql:ro" pgvector/pgvector:0.8.7-pg17-bookworm >/dev/null
    docker run -d --name "$P-sqs" --network "$P" --network-alias lt-sqs -v "$WORK/elasticmq.conf:/opt/elasticmq.conf:ro" softwaremill/elasticmq-native:1.7.1 >/dev/null
    docker run -d --name "$P-redis" --network "$P" --network-alias lt-redis valkey/valkey:8.1.12-alpine >/dev/null
    docker run -d --name "$P-fcm" --network "$P" --network-alias lt-fcm -v "$HERE:/lt:ro" -v "$WORK:/tls:ro" ai-care-worker:loadtest node /lt/fake-fcm.mjs >/dev/null
    until docker exec "$P-db" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1; do sleep 1; done
    docker exec "$P-db" psql -q -U postgres -v ON_ERROR_STOP=1 -v pw=local -f /lt/db-up.sql
    docker run --rm --network "$P" "${ENVS[@]}" ai-care-api:loadtest node dist/db/migrate.js up | tail -1
    # 워커는 443 으로 부르므로 받은 연결을 8443 으로 넘기는 Service 역할이 필요. 로컬은 워커와 같은 네트워크 안에서 443 을 직접 엶
    docker run -d --name "$P-fcm443" --network "$P" --network-alias lt-fcm443 --user root -v "$HERE:/lt:ro" ai-care-worker:loadtest \
      node -e 'require("net").createServer(c=>{const s=require("net").connect(8443,"lt-fcm");c.pipe(s).pipe(c);for(const x of[c,s])x.on("error",()=>{c.destroy();s.destroy()})}).listen(443)' >/dev/null
    ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$P-fcm443")
    for n in 1 2; do
      docker run -d --name "$P-worker$n" --network "$P" --network-alias lt-worker$n "${ENVS[@]}" --add-host "fcm.googleapis.com:$ip" --add-host "oauth2.googleapis.com:$ip" \
        -e WORKER_QUEUES=emergency -e DB_OUTBOX_POOL_MAX=5 -e PUSH_PROVIDER=fcm -e GOOGLE_APPLICATION_CREDENTIALS=/fcm/service-account.json -e NODE_EXTRA_CA_CERTS=/fcm/ca.pem \
        -e AUTH_JWT_SECRET=loadtest-only-loadtest-only-loadtest -e REDIS_URL=redis://lt-redis:6379 -e OPS_ALERT_PROVIDER=console -e MOCK_119_PROVIDER=console \
        -v "$WORK:/fcm:ro" ai-care-worker:loadtest >/dev/null
    done
    sleep 5; docker logs "$P-worker1" 2>&1 | tail -20
    ;;
  run)
    shift
    docker run --rm --name "$P-driver" --network "$P" --network-alias lt-driver "${ENVS[@]}" -e DB_OUTBOX_POOL_MAX=4 -e FAKE_FCM_URL=http://lt-fcm:8080 -v "$HERE:/app/loadtest:ro" ai-care-worker:loadtest node loadtest/driver.mjs "$@"
    ;;
  down) down ;;
  *) sed -n '2,6p' "$0"; exit 2 ;;
esac
