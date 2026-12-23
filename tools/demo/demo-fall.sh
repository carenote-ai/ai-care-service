#!/usr/bin/env bash
# 낙상 이벤트 한 번 보내기. demo-up.sh가 켜져 있어야 합니다.
#
# 사용법:
#   tools/demo/demo-fall.sh            # lying: 계속 누워 있음 → 1차·2차 무응답이면 재확인 뒤 119(모의)
#   tools/demo/demo-fall.sh recover    # recover: 재확인 때 일어남 → 회복
#
# 무응답 각본 시간: demo-timings.env 기본값(READ_TIMEOUT_SEC 20초·RECHECK_SEC 10초)이면 낙상 → 약 20초 2차 → 약 40초 재확인 → 약 50초 119.
# 위 설명은 1·2차 담당자(TEST-S01·TEST-W01)가 모두 폰에 로그인했을 때의 모습입니다(안 한 담당자에게는 알림이 오지 않음. README.md 6장).
# 재확인이 끝나기 전에 이 명령을 끄면 119가 나가지 않습니다(#129). 끝날 때까지 두세요.
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "$0")/../.." && pwd)}"
SCENARIO="${1:-lying}"
MAX_SECONDS="${MAX_SECONDS:-120}"

case "$SCENARIO" in
  lying|recover) ;;
  *) echo "각본은 lying 또는 recover입니다"; exit 1 ;;
esac

curl -sf http://localhost:3000/health >/dev/null || { echo "[낙상] api(3000)가 꺼져 있습니다. tools/demo/demo-up.sh를 먼저 켜세요."; exit 1; }

cd "$REPO"
echo "[낙상] 각본 $SCENARIO, 최대 ${MAX_SECONDS}초. 시작: $(date +%H:%M:%S)"
pnpm --filter @ai-care/device-simulator simulate fall --scenario "$SCENARIO" --max-seconds "$MAX_SECONDS"
