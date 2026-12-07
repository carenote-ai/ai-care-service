#!/usr/bin/env bash
# 로컬 의존 서비스 검증. 하나라도 실패하면 0이 아닌 값으로 끝납니다.
# 사용: infra/local/verify.sh (어느 폴더에서 실행해도 됨)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE="$DIR/compose.yaml"

# 접속 값: .env가 있으면 그것을, 없으면 .env.example을 읽는다
ENV_FILE="$DIR/.env.example"
[ -f "$DIR/.env" ] && ENV_FILE="$DIR/.env"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

# 사용자의 ~/.aws 설정이 끼어들지 않게 한다 (자격 증명은 .env의 더미 값)
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null
export AWS_DEFAULT_REGION="$AWS_REGION" AWS_PAGER=""

dc() { docker compose -f "$COMPOSE" "$@"; }
sqs() { aws --endpoint-url "$SQS_ENDPOINT" sqs "$@"; }
s3() { aws --endpoint-url "$S3_ENDPOINT" s3api "$@"; }

RUN_ID="verify-$$-$(date +%s)"
TMP="$(mktemp -d)"
FAILS=0
# 정리 대상 (실패로 중간에 끝나도 trap에서 지운다)
CLEAN_QUEUES=()

# 큐에서 body가 $2인 메시지를 모두 지운다 (다른 메시지는 건드리지 않음)
sqs_delete_marker() {
  local q="$1" marker="$2" h
  for h in $(sqs receive-message --queue-url "$q" --max-number-of-messages 10 \
      --visibility-timeout 30 \
      --query "Messages[?Body=='$marker'].ReceiptHandle" --output text 2>/dev/null || true); do
    [ "$h" = "None" ] || sqs delete-message --queue-url "$q" --receipt-handle "$h" >/dev/null 2>&1 || true
  done
}

cleanup() {
  local q
  for q in "${CLEAN_QUEUES[@]:-}"; do
    [ -n "$q" ] && sqs_delete_marker "$q" "$RUN_ID"
  done
  s3 delete-object --bucket "$S3_BUCKET" --key "$RUN_ID.txt" >/dev/null 2>&1 || true
  curl -fsS -X DELETE "$MAILPIT_UI_URL/api/v1/search?query=subject:$RUN_ID" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# check "이름" 함수 : 함수가 0이면 OK, 아니면 FAIL (함수가 출력한 마지막 줄이 이유)
check() {
  local name="$1" out
  shift
  if out="$("$@" 2>&1)"; then
    echo "[OK] $name"
  else
    echo "[FAIL] $name: $(printf '%s' "$out" | tail -n 1)"
    FAILS=$((FAILS + 1))
  fi
}
# check는 함수를 $(...) 서브셸에서 돌리고, if 안이라 set -e가 꺼진다.
# return이면 뒤 줄이 계속 실행돼 앞의 실패가 덮이므로, exit로 그 서브셸을 바로 끝낸다.
fail() { echo "$*"; exit 1; }

# --- 1. PostgreSQL ---
t_pg_ready() {
  dc exec -T postgres pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null || fail "pg_isready 실패"
}
t_pg_select() {
  local r
  r="$(dc exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -c 'SELECT 1')" || fail "SELECT 1 실행 실패"
  [ "$r" = "1" ] || fail "SELECT 1 결과가 '$r'"
}
t_pg_vector() {
  local r
  r="$(dc exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -c "SELECT extversion FROM pg_extension WHERE extname='vector'")" || fail "vector 확인 실패"
  [ -n "$r" ] || fail "vector 확장이 없음 (예전 볼륨이면 docker compose down -v 후 다시 up)"
}

# --- 2. Valkey ---
t_valkey_ping() {
  local r
  r="$(dc exec -T -e REDISCLI_AUTH="$VALKEY_PASSWORD" valkey valkey-cli ping)" || fail "PING 실행 실패"
  [ "$r" = "PONG" ] || fail "PING 응답이 '$r'"
}

# --- 3. SQS ---
t_sqs_queues() {
  local urls q
  urls="$(sqs list-queues --query 'QueueUrls' --output text)" || fail "list-queues 실패"
  for q in "$SQS_EMERGENCY_QUEUE_URL" "$SQS_EMERGENCY_DLQ_URL" "$SQS_REPORT_QUEUE_URL" "$SQS_REPORT_DLQ_URL"; do
    case "$urls" in *"${q##*/}"*) ;; *) fail "큐 없음: ${q##*/}" ;; esac
  done
}
t_sqs_redrive_policy() {
  local q dlq p
  for pair in "$SQS_EMERGENCY_QUEUE_URL|$SQS_EMERGENCY_DLQ_URL" "$SQS_REPORT_QUEUE_URL|$SQS_REPORT_DLQ_URL"; do
    q="${pair%%|*}"; dlq="${pair##*|}"
    p="$(sqs get-queue-attributes --queue-url "$q" --attribute-names RedrivePolicy \
      --query 'Attributes.RedrivePolicy' --output text)" || fail "속성 조회 실패: ${q##*/}"
    case "$p" in *"${dlq##*/}\""*) ;; *) fail "${q##*/}의 DLQ가 ${dlq##*/}이 아님: $p" ;; esac
    case "$p" in *'"maxReceiveCount":3'* | *'"maxReceiveCount": 3'*) ;; *) fail "${q##*/}의 maxReceiveCount가 3이 아님: $p" ;; esac
  done
}
count_marker() { # 큐에서 바로 받아 보이는 marker 메시지 수 (받은 메시지는 곧바로 다시 보이게 함)
  sqs receive-message --queue-url "$1" --max-number-of-messages 10 --visibility-timeout 0 \
    --query "length(Messages[?Body=='$RUN_ID'])" --output text 2>/dev/null | grep -E '^[0-9]+$' || echo 0
}
t_sqs_delay() {
  local q="$SQS_REPORT_QUEUE_URL"
  CLEAN_QUEUES+=("$q")
  sqs send-message --queue-url "$q" --message-body "$RUN_ID" --delay-seconds 2 >/dev/null || fail "send-message 실패"
  [ "$(count_marker "$q")" = "0" ] || fail "지연 메시지가 바로 보임"
  sleep 3
  [ "$(count_marker "$q")" = "1" ] || fail "3초 뒤에도 지연 메시지가 안 보임"
}
t_sqs_redrive() {
  local q="$SQS_EMERGENCY_QUEUE_URL" dlq="$SQS_EMERGENCY_DLQ_URL" i
  CLEAN_QUEUES+=("$q" "$dlq")
  sqs send-message --queue-url "$q" --message-body "$RUN_ID" >/dev/null || fail "send-message 실패"
  for i in 1 2 3; do
    [ "$(count_marker "$q")" = "1" ] || fail "${i}번째 받기에서 메시지가 안 보임"
  done
  # SQS처럼 maxReceiveCount를 넘는 4번째 받기에서 DLQ로 옮겨지며, 이때 원본 큐엔 안 보인다
  [ "$(count_marker "$q")" = "0" ] || fail "4번째 받기에서도 원본 큐에 메시지가 보임"
  # DLQ 이동이 비동기일 수 있어 잠시 기다린다
  for i in 1 2 3 4 5; do
    [ "$(count_marker "$dlq")" = "1" ] && return 0
    sleep 1
  done
  fail "3번 받고 4번째 시도 뒤에도 DLQ에 메시지가 없음"
}

# --- 4. S3 ---
t_s3_roundtrip() {
  echo "$RUN_ID" >"$TMP/in.txt"
  s3 put-object --bucket "$S3_BUCKET" --key "$RUN_ID.txt" --body "$TMP/in.txt" >/dev/null || fail "put-object 실패"
  s3 get-object --bucket "$S3_BUCKET" --key "$RUN_ID.txt" "$TMP/out.txt" >/dev/null || fail "get-object 실패"
  cmp -s "$TMP/in.txt" "$TMP/out.txt" || fail "받은 내용이 올린 내용과 다름"
}

# --- 5. Mailpit ---
t_mailpit() {
  python3 - "$SMTP_HOST" "$SMTP_PORT" "$RUN_ID" <<'PY' || fail "SMTP 발송 실패"
import smtplib, sys
from email.message import EmailMessage
m = EmailMessage()
m["From"], m["To"], m["Subject"] = "verify@local.test", "to@local.test", sys.argv[3]
m.set_content("verify")
with smtplib.SMTP(sys.argv[1], int(sys.argv[2]), timeout=5) as s:
    s.send_message(m)
PY
  local i r
  for i in 1 2 3 4 5; do
    r="$(curl -fsS "$MAILPIT_UI_URL/api/v1/search?query=subject:$RUN_ID" | python3 -c 'import json,sys; print(json.load(sys.stdin)["messages_count"])')" || fail "Mailpit API 호출 실패"
    [ "$r" = "1" ] && return 0
    sleep 1
  done
  fail "Mailpit에 보이는 메일이 ${r}통 (기대 1통)"
}

check "PostgreSQL pg_isready" t_pg_ready
check "PostgreSQL SELECT 1" t_pg_select
check "PostgreSQL vector 확장" t_pg_vector
check "Valkey PING" t_valkey_ping
check "SQS 큐 4개 존재" t_sqs_queues
check "SQS RedrivePolicy (DLQ, maxReceiveCount=3)" t_sqs_redrive_policy
check "SQS 지연 메시지 (DelaySeconds=2)" t_sqs_delay
check "SQS redrive (3번 받은 뒤 다음 받기에서 DLQ로 이동)" t_sqs_redrive
check "S3 업로드/다운로드 일치" t_s3_roundtrip
check "Mailpit 메일 1통 확인" t_mailpit

# --- 6. LiveKit (떠 있을 때만) ---
if [ -n "$(dc --profile live ps -q --status running livekit 2>/dev/null || true)" ]; then
  t_livekit() { curl -fsS -o /dev/null "http://localhost:7880/" || fail "7880 응답 없음"; }
  check "LiveKit 7880 응답" t_livekit
else
  echo "[SKIP] LiveKit (live profile이 떠 있지 않음)"
fi

if [ "$FAILS" -ne 0 ]; then
  echo "실패 $FAILS건"
  exit 1
fi
echo "모두 통과"
