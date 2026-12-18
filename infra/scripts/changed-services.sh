#!/usr/bin/env bash
# 바뀐 파일 목록(표준 입력, 한 줄에 하나)을 받아 다시 빌드할 서비스를 JSON 배열로 출력합니다(SPEC-ci 2단계).
# 예: git diff --name-only A B | infra/scripts/changed-services.sh  →  ["api","worker"]
# 새 서비스나 공통 패키지가 생기면 아래 case 에 경로를 더합니다.
set -euo pipefail
hit=" "
while IFS= read -r f; do
  case "$f" in
    pnpm-lock.yaml|package.json|pnpm-workspace.yaml|turbo.json|tsconfig.base.json|packages/contracts/*)
      hit+="fe api worker dlq-handler " ;;
    .github/workflows/build.yml|.dockerignore)
      hit+="fe api worker dlq-handler ml " ;;
    apps/care-app/*|apps/admin-web/*|apps/nginx/*|apps/Dockerfile|packages/ui/*)
      hit+="fe " ;;
    packages/shared/*)
      hit+="api worker dlq-handler " ;;
    config/*)
      hit+="api worker dlq-handler ml " ;;
    backend/api/*) hit+="api " ;;
    backend/worker/*) hit+="worker " ;;
    backend/dlq-handler/*) hit+="dlq-handler " ;;
    ml/fall-pose-training/*) hit+="ml " ;;
  esac
done
out=""
for s in fe api worker dlq-handler ml; do
  [[ "$hit" == *" $s "* ]] && out+="${out:+,}\"$s\""
done
echo "[$out]"
