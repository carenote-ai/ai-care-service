#!/usr/bin/env bash
# 시연 서버 끄기 (macOS). demo-up.sh가 남긴 것까지 모두 끕니다.
# 끄는 것: demo-up.sh, 공유 폴더의 api·worker tsx watch, 3000·3001·5173 포트를 듣는 프로세스
# api·worker 감시 프로세스는 이 저장소 경로로만 찾습니다. 다른 작업 폴더(worktree)의 것은 끄지 않습니다.
# 단, 3000·3001·5173 포트를 듣는 프로세스는 어느 폴더의 것이든 끕니다.
#
# 사용법: 저장소 루트에서 tools/demo/demo-down.sh
set -uo pipefail

REPO="${REPO:-$(cd "$(dirname "$0")/../.." && pwd)}"
PORTS=(3000 3001 5173)
say() { printf '\n[시연 끄기] %s\n' "$*"; }

listening() {
  local p
  for p in "${PORTS[@]}"; do lsof -nP -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null; done | sort -u
}

# 1) demo-up.sh 본체(정리 동작이 자식까지 끔)
pkill -TERM -f 'tools/demo/demo-up\.sh' 2>/dev/null && say "demo-up.sh에 끄기 신호를 보냄"

# 2) 남는 tsx watch(이 저장소의 api·worker만)
pkill -TERM -f "${REPO}/backend/(api|worker)/node_modules/.bin/.*tsx.* watch" 2>/dev/null && say "남은 api·worker 감시 프로세스를 끔"

# 3) 포트를 아직 듣는 프로세스
for _ in 1 2 3 4 5; do
  pids="$(listening)"
  [[ -z "$pids" ]] && break
  sleep 1
done
pids="$(listening)"
if [[ -n "$pids" ]]; then
  say "포트를 아직 쓰는 프로세스를 끔: $(echo "$pids" | tr '\n' ' ')"
  echo "$pids" | xargs kill -TERM 2>/dev/null || true
  sleep 2
fi

pids="$(listening)"
if [[ -n "$pids" ]]; then
  say "아직 남아 있습니다. 확인하세요:"
  for p in "${PORTS[@]}"; do lsof -nP -iTCP:"$p" -sTCP:LISTEN | tail -n +2; done
  exit 1
fi
say "꺼졌습니다. 3000·3001·5173 포트가 비었습니다"
