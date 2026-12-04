#!/usr/bin/env bash
# ArgoCD가 private 저장소 ai-care-deploy를 읽을 수 있게 GitHub App 자격 증명을 넣습니다.
# 조직에서 deploy key가 꺼져 있어 GitHub App을 씁니다(docs/04-infra/GitHub_App_ArgoCD_설정_가이드.md).
# ArgoCD는 App 개인키로 1시간짜리 설치 토큰을 받아 저장소를 읽고, 만료되면 알아서 다시 받습니다.
# ephemeral apply 직후 한 번 실행합니다(SPEC-gitops "아침·밤 순서" 3번). 여러 번 실행해도 결과가 같습니다.
# 값은 Secrets Manager(ai-care/argocd/repo-key)에서 바로 클러스터로 갑니다. Git·Terraform state에 남지 않습니다.
# 금고 값 형식(JSON): {"appId":"123","installationId":"456","privateKey":"-----BEGIN RSA PRIVATE KEY-----\n..."}
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
CLUSTER="${CLUSTER_NAME:-ai-care}"
REPO_URL="https://github.com/carenote-ai/ai-care-deploy.git"
SECRET_ID="ai-care/argocd/repo-key"

# 엉뚱한 클러스터에 넣지 않도록 현재 kubectl 대상이 우리 클러스터인지 확인합니다.
context="$(kubectl config current-context)"
if [[ "$context" != *":cluster/${CLUSTER}" ]]; then
  echo "현재 kubectl 대상이 ${CLUSTER} 클러스터가 아닙니다: ${context}" >&2
  echo "먼저 실행: aws eks update-kubeconfig --name ${CLUSTER} --region ${REGION}" >&2
  exit 1
fi

value="$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text)"

# 값이 빠졌거나 형식이 틀리면 ArgoCD가 조용히 접근 실패만 반복하므로 여기서 멈춥니다.
if ! jq -e '(.appId|tostring|test("^[0-9]+$")) and (.installationId|tostring|test("^[0-9]+$")) and (.privateKey|test("PRIVATE KEY"))' \
  >/dev/null 2>&1 <<<"$value"; then
  echo "${SECRET_ID} 값이 {appId, installationId(숫자), privateKey(PEM)} JSON 형식이 아닙니다." >&2
  exit 1
fi
app_id="$(jq -r '.appId|tostring' <<<"$value")"
installation_id="$(jq -r '.installationId|tostring' <<<"$value")"

# 개인키를 명령 인자(--from-literal)로 넘기면 ps에 보이므로 파일 디스크립터로 넘깁니다.
kubectl -n argocd create secret generic ai-care-deploy-repo \
  --from-literal=type=git \
  --from-literal=url="$REPO_URL" \
  --from-literal=githubAppID="$app_id" \
  --from-literal=githubAppInstallationID="$installation_id" \
  --from-file=githubAppPrivateKey=<(jq -r '.privateKey' <<<"$value") \
  --dry-run=client -o yaml \
  | kubectl label --local -f - argocd.argoproj.io/secret-type=repository -o yaml \
  | kubectl apply -f -

echo "ArgoCD 저장소 자격 증명(GitHub App ${app_id})을 넣었습니다. 루트 앱이 몇 분 안에 동기화를 시작합니다."
