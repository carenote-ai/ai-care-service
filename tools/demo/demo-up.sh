#!/usr/bin/env bash
# 시연 서버 한 번에 켜기 (macOS). 끄려면 이 터미널에서 Ctrl+C 또는 tools/demo/demo-down.sh.
# 처음 세팅과 준비물은 같은 폴더의 README.md를 보세요.
#
# 켜는 것: api(3000) · worker(3001) · 앱 개발 서버(5173, mock 끔, 같은 Wi-Fi 폰 접속 허용) · 시드 기기 heartbeat
#          · 활동 요약 한 번(시드 안방·거실, 지난 3시간분. 일일 리포트의 활동 요약·"어디서"에 쓰임, #380)
# 시연 프로필(demo, 1·2차 20초 · 재확인 10초)로 띄웁니다. 저장소의 config/detection.yaml은 고치지 않습니다.
#
# 사용법:
#   demo-up.sh            # 119(모의)를 Discord 119 채널로 보냄. infra/local/.env에 아래 두 줄이 있어야 함
#                         #   MOCK_119_PROVIDER=discord
#                         #   DISCORD_119_WEBHOOK_URL=<웹훅 주소>   (비밀값. 저장소·채팅에 쓰지 않음)
#   demo-up.sh --console  # Discord로 보내지 않고 worker 로그에만 남김(가짜 구현)
#
# 저장소 루트에서: tools/demo/demo-up.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="${REPO:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
LOG_DIR="${LOG_DIR:-${TMPDIR:-/tmp}/carenote-demo-logs}"
DEMO_CONFIG="${TMPDIR:-/tmp}/detection.demo.yaml"
PROVIDER_MODE="discord"
[[ "${1:-}" == "--console" ]] && PROVIDER_MODE="console"

cd "$REPO"
mkdir -p "$LOG_DIR"

say() { printf '\n[시연] %s\n' "$*"; }

ENV_FILE="infra/local/.env"
read_key() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }

# 1) 119 전송 방식. 웹훅 값은 화면에 찍지 않습니다.
if [[ "$PROVIDER_MODE" == "discord" ]]; then
  MOCK_119_PROVIDER="$(read_key MOCK_119_PROVIDER || true)"
  DISCORD_119_WEBHOOK_URL="$(read_key DISCORD_119_WEBHOOK_URL || true)"
  if [[ "$MOCK_119_PROVIDER" != "discord" || -z "$DISCORD_119_WEBHOOK_URL" ]]; then
    echo "[시연] infra/local/.env에 MOCK_119_PROVIDER=discord 와 DISCORD_119_WEBHOOK_URL 값이 필요합니다."
    echo "       Discord 없이 확인하려면: $0 --console"
    exit 1
  fi
  export MOCK_119_PROVIDER DISCORD_119_WEBHOOK_URL
  say "119(모의): Discord 119 채널로 보냄"
else
  export MOCK_119_PROVIDER="console"
  unset DISCORD_119_WEBHOOK_URL || true
  say "119(모의): worker 로그에만 남김(--console)"
fi

# 119 메시지의 접수 내역 링크 주소. 없으면 api·worker가 119 접수 함수를 켜지 않습니다.
export ADMIN_WEB_BASE_URL="${ADMIN_WEB_BASE_URL:-http://localhost:5174}"

# dev 워커는 infra/local/.env를 읽지 않으므로(.env.example만 읽음) 필요한 값을 여기서 넘깁니다.
# FCM(#98): infra/local/.env에 PUSH_PROVIDER=fcm, GOOGLE_APPLICATION_CREDENTIALS=<키 파일 경로>
# 경로는 절대 경로, ~로 시작하는 경로, 저장소 루트 기준 상대 경로(예: .secrets/firebase-sa.json) 모두 됩니다.
PUSH_PROVIDER="$(read_key PUSH_PROVIDER || true)"
GOOGLE_APPLICATION_CREDENTIALS="$(read_key GOOGLE_APPLICATION_CREDENTIALS || true)"
GOOGLE_APPLICATION_CREDENTIALS="${GOOGLE_APPLICATION_CREDENTIALS/#\~/$HOME}"
if [[ -n "$GOOGLE_APPLICATION_CREDENTIALS" && "$GOOGLE_APPLICATION_CREDENTIALS" != /* ]]; then
  GOOGLE_APPLICATION_CREDENTIALS="$REPO/$GOOGLE_APPLICATION_CREDENTIALS"
fi
if [[ "$PUSH_PROVIDER" == "fcm" ]]; then
  if [[ "$GOOGLE_APPLICATION_CREDENTIALS" != /* || ! -r "$GOOGLE_APPLICATION_CREDENTIALS" ]]; then
    echo "[시연] PUSH_PROVIDER=fcm인데 키 파일을 읽을 수 없습니다(GOOGLE_APPLICATION_CREDENTIALS). infra/local/.env의 경로를 고치세요."
    exit 1
  fi
  export PUSH_PROVIDER GOOGLE_APPLICATION_CREDENTIALS
  say "푸시: FCM으로도 보냄(키 파일 있음). 첫 낙상 뒤 worker 로그의 'FCM 발송 결과'를 확인하세요"
else
  unset PUSH_PROVIDER GOOGLE_APPLICATION_CREDENTIALS || true
  say "푸시: WebSocket만(앱이 앞에 켜져 있어야 받음)"
fi

# LLM(#152·#116): infra/local/.env에 LLM_PROVIDER·LLM_BASE_URL·LLM_MODEL·LLM_API_KEY. 없으면 가짜 LLM(mock)
# worker의 --env-file(.env.example)은 이미 있는 환경변수를 덮지 않으므로, 여기서 export한 값이 쓰입니다.
# LLM_API_KEY는 비밀값입니다. 값은 화면·로그에 찍지 않고 "키 있음/없음"만 알립니다.
LLM_PROVIDER="$(read_key LLM_PROVIDER || true)"; LLM_BASE_URL="$(read_key LLM_BASE_URL || true)"; LLM_MODEL="$(read_key LLM_MODEL || true)"
LLM_API_KEY="$(read_key LLM_API_KEY || true)"
export LLM_PROVIDER="${LLM_PROVIDER:-mock}" LLM_BASE_URL LLM_MODEL LLM_API_KEY
# 주소 확인. 키는 명령줄 인자가 아니라 표준 입력(curl -K -)으로 넘겨 ps에 보이지 않게 합니다(printf는 셸 내장 명령).
llm_probe() {
  local url="${LLM_BASE_URL%/}/models"
  if [[ -n "$LLM_API_KEY" ]]; then
    printf 'header = "Authorization: Bearer %s"\n' "$LLM_API_KEY" | curl -s -o /dev/null -w '%{http_code}' --max-time 5 -K - "$url" 2>/dev/null || true
  else
    curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true
  fi
}
if [[ "$LLM_PROVIDER" == "mock" ]]; then
  say "LLM: 가짜 구현(mock)"
else
  LLM_KEY_STATE="키 없음"; [[ -n "$LLM_API_KEY" ]] && LLM_KEY_STATE="키 있음"
  LLM_STATUS="$(llm_probe)"
  case "$LLM_STATUS" in
    2??) ;;
    401|403) echo "[시연] 경고: LLM 주소는 닿지만 인증에 실패했습니다(HTTP $LLM_STATUS, $LLM_KEY_STATE). infra/local/.env의 LLM_API_KEY를 확인하세요." ;;
    ""|000) echo "[시연] 경고: LLM 주소에 닿지 않습니다($LLM_BASE_URL). Ollama가 켜져 있는지, 주소가 맞는지 보세요." ;;
    *) echo "[시연] 경고: LLM 주소 확인 응답이 HTTP $LLM_STATUS입니다($LLM_BASE_URL). 주소를 확인하세요." ;;
  esac
  say "LLM: $LLM_PROVIDER / ${LLM_MODEL:-<모델 없음>} ($LLM_KEY_STATE)"
fi

# 2) local:up 컨테이너의 api·worker·dlq-handler는 포트가 겹치고 119가 꺼져 있어 멈춥니다.
for c in ai-care-local-api-1 ai-care-local-worker-1 ai-care-local-dlq-handler-1; do
  if docker ps --format '{{.Names}}' | grep -qx "$c"; then docker stop "$c" >/dev/null && say "컨테이너 멈춤: $c"; fi
done
for p in 3000 3001 5173; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[시연] 포트 ${p}를 이미 쓰는 프로그램이 있습니다. 끄고 다시 실행하세요:"; lsof -nP -iTCP:"$p" -sTCP:LISTEN | tail -n +2; exit 1
  fi
done

# 3) 시연 프로필 사본. 체인 시간은 이 스크립트 옆의 demo-timings.env에서 읽습니다.
TIMINGS_FILE="${TIMINGS_FILE:-$SCRIPT_DIR/demo-timings.env}"
timing() { [[ -f "$TIMINGS_FILE" ]] && grep -E "^$1=" "$TIMINGS_FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]' || true; }
READ_T="$(timing READ_TIMEOUT_SEC)"; ACTION_T="$(timing ACTION_TIMEOUT_SEC)"; RECHECK_T="$(timing RECHECK_SEC)"; TTL_T="$(timing PUSH_TTL_SEC)"
DAY_CAP="$(timing EMERGENCY_CALL_MAX_PER_DAY)"; SYS_CAP="$(timing SYSTEM_CALL_MAX_COUNT)"
for v in "$READ_T" "$ACTION_T" "$RECHECK_T" "$TTL_T" "$DAY_CAP" "$SYS_CAP"; do
  [[ -z "$v" || "$v" =~ ^[1-9][0-9]*$ ]] || { echo "[시연] demo-timings.env 값은 1 이상의 정수여야 합니다: '$v'"; exit 1; }
done
# 저장소 파일이 이미 profile: demo(#662)면 sed는 바꿀 줄이 없어 그대로 지나갑니다. operation으로 되돌린 뒤에도 사본은 demo가 되게 남겨 둡니다.
sed 's/^profile: operation/profile: demo/' config/detection.yaml | awk -v r="$READ_T" -v a="$ACTION_T" -v c="$RECHECK_T" -v t="$TTL_T" -v dc="$DAY_CAP" -v sc="$SYS_CAP" '
  /^  demo:/ { demo=1 } /^  operation:/ { demo=0 }
  demo && /^      read_timeout_sec:/   && r!="" { sub(/: [0-9]+/, ": " r) }
  demo && /^      action_timeout_sec:/ && a!="" { sub(/: [0-9]+/, ": " a) }
  demo && /^      recheck_sec:/        && c!="" { sub(/: [0-9]+/, ": " c) }
  demo && /^      push_ttl_sec:/       && t!="" { sub(/: [0-9]+/, ": " t) }
  demo && /^      emergency_call_max_per_day:/ && dc!="" { sub(/: [0-9]+/, ": " dc) }
  demo && /^      system_call_max_count:/      && sc!="" { sub(/: [0-9]+/, ": " sc) }
  { print }' > "$DEMO_CONFIG"
grep -q '^profile: demo' "$DEMO_CONFIG" || { echo "[시연] 시연 프로필 사본을 만들지 못했습니다"; exit 1; }
export DETECTION_CONFIG_PATH="$DEMO_CONFIG"
say "시연 프로필: $DEMO_CONFIG"
say "119 상한: 대상자 하루 $(awk '/^  demo:/{d=1} /^  operation:/{d=0} d && /^      emergency_call_max_per_day:/{print $2}' "$DEMO_CONFIG")건, 10분에 $(awk '/^  demo:/{d=1} /^  operation:/{d=0} d && /^      system_call_max_count:/{print $2}' "$DEMO_CONFIG")건(시연 사본)"
say "체인 시간(초): $(awk '/^  demo:/{d=1} /^  operation:/{d=0} d && /_sec:/ && /(read_timeout|action_timeout|recheck|push_ttl)/{gsub(/ *#.*/,""); gsub(/^ +/,""); printf "%s  ", $0}' "$DEMO_CONFIG")"

# 4) 앱이 쓰는 공통 패키지 빌드(오래된 dist면 화면 오류가 남)
say "공통 패키지 빌드 중…"
pnpm turbo run build --filter=@ai-care/care-app^... > "$LOG_DIR/build.log" 2>&1 || { echo "[시연] 빌드 실패: $LOG_DIR/build.log"; exit 1; }

# 5) 띄우기
PIDS=()
cleanup() {
  say "끄는 중…"
  for pid in "${PIDS[@]}"; do pkill -TERM -P "$pid" 2>/dev/null || true; kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  say "꺼졌습니다. 컨테이너를 다시 켜려면: pnpm local:up"
}
trap cleanup EXIT INT TERM

pnpm --filter @ai-care/api dev > "$LOG_DIR/api.log" 2>&1 & PIDS+=($!)
pnpm --filter @ai-care/worker dev > "$LOG_DIR/worker.log" 2>&1 & PIDS+=($!)
(cd apps/care-app && VITE_USE_MOCK_API=false DEV_API_PROXY_TARGET=http://localhost:3000 pnpm exec vite --host 0.0.0.0 --port 5173 --strictPort) > "$LOG_DIR/app.log" 2>&1 & PIDS+=($!)

say "api 기다리는 중…"
for _ in $(seq 1 60); do curl -sf http://localhost:3000/health >/dev/null && break; sleep 1; done
curl -sf http://localhost:3000/health >/dev/null || { echo "[시연] api가 뜨지 않았습니다: $LOG_DIR/api.log"; exit 1; }

pnpm --filter @ai-care/device-simulator simulate heartbeat --all-seed-devices --count 0 > "$LOG_DIR/heartbeat.log" 2>&1 & PIDS+=($!)

# 활동 요약(#380): 감지 앱 대신 지난 몇 시간분을 한 번 보냅니다. 같은 시간대를 다시 보내도 서버에 한 번만 남습니다.
if pnpm --filter @ai-care/device-simulator simulate activity > "$LOG_DIR/activity.log" 2>&1; then
  say "활동 요약: 시드 안방·거실의 지난 3시간분을 보냄"
else
  echo "[시연] 경고: 활동 요약을 보내지 못했습니다(시연은 계속됩니다): $LOG_DIR/activity.log"
fi

sleep 3
if grep -q "119 접수 함수를 켜지 않음" "$LOG_DIR/api.log" "$LOG_DIR/worker.log"; then
  echo "[시연] 경고: 119 접수 함수가 꺼져 있습니다. 로그를 보세요: $LOG_DIR/api.log, $LOG_DIR/worker.log"
fi

IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
cat <<EOF

[시연] 준비됐습니다.
  PC 브라우저:  http://localhost:5173
  폰(같은 Wi-Fi): http://${IP:-<PC IP>}:5173  (APK는 이 주소로 만든 것을 씀)
  낙상 보내기:  다른 터미널에서 tools/demo/demo-fall.sh  (회복 각본: tools/demo/demo-fall.sh recover)
  일일 리포트: 다른 터미널에서 pnpm --filter @ai-care/api report:generate -- --recipient TEST-S01 --date <오늘 YYYY-MM-DD>
               (같은 날짜는 한 번만 만들어짐. 이미 만든 날짜는 활동 요약을 보내도 0분으로 남음.
                리허설은 발표 날짜 말고 다른 --date나 별도 DB로. 00:00~02:59에 켜면 지난 3시간 일부가 전날로 빠짐)
  로그:        $LOG_DIR/{api,worker,app,heartbeat,activity}.log
  끄기:        이 터미널에서 Ctrl+C 또는 tools/demo/demo-down.sh
EOF

# 119 관련 로그만 이 화면에 보여 줍니다.
tail -n 0 -F "$LOG_DIR/worker.log" "$LOG_DIR/api.log" 2>/dev/null | grep --line-buffered -E "119|ESCALATED|NOTIFYING|RECHECK|FCM|error" &
PIDS+=($!)
wait
