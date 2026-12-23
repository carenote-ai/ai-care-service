#!/usr/bin/env bash
# 서비스 JSON 배열(표준 입력) 중 베이스 이미지(Dockerfile 의 FROM 줄)가 두 커밋 사이에 바뀐 것만 JSON 배열로 출력합니다(#1082).
# 예: echo '["fe","api"]' | infra/scripts/base-changed.sh <이전 커밋> <새 커밋>  →  ["fe"]
# 이전 커밋이 비었거나 그 커밋에 Dockerfile 이 없으면 바뀐 것으로 봅니다(검사하는 쪽이 안전).
set -euo pipefail
old="${1-}" new="$2" out=""
froms() { git show "$1:$2" 2>/dev/null | tr -d '\r' | grep -iE '^[[:space:]]*FROM[[:space:]]' || true; }
for s in $(jq -r '.[]' | tr -d '\r'); do
  case "$s" in
    fe) f=apps/Dockerfile ;;
    ml) f=ml/fall-pose-training/Dockerfile ;;
    *) f="backend/$s/Dockerfile" ;;
  esac
  if [[ -z "$old" || "$(froms "$old" "$f")" != "$(froms "$new" "$f")" ]]; then out+="${out:+,}\"$s\""; fi
done
echo "[$out]"
