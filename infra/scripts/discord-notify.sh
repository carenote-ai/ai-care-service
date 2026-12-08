#!/usr/bin/env bash
# Discord 운영 채널(#ops-알림)에 메시지 1개를 보냅니다(SPEC-ci). 원복·삭제 워크플로가 결과를 알릴 때 씁니다.
# 웹훅 주소는 Secrets Manager ai-care/discord/ops-webhook-url 에서 읽고 화면·로그에 찍지 않습니다.
# 개인정보를 넣지 않습니다(공통 규약). 사용: infra/scripts/discord-notify.sh "메시지"
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
msg="${1:?메시지가 필요합니다}"

url="$(aws secretsmanager get-secret-value --secret-id ai-care/discord/ops-webhook-url --region "$REGION" \
  --query SecretString --output text)"
[[ -n "${GITHUB_ACTIONS:-}" ]] && echo "::add-mask::${url}"

# Discord 메시지 한도 2000자
body="$(jq -n --arg c "${msg:0:1900}" '{content: $c, allowed_mentions: {parse: []}}')"
curl -fsS --retry 3 --retry-delay 2 -H 'Content-Type: application/json' -d "$body" "$url" >/dev/null
