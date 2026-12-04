#!/usr/bin/env bash
# ArgoCD가 private 저장소 ai-care-deploy를 읽을 수 있게 읽기 전용 deploy key를 넣습니다.
# ephemeral apply 직후 한 번 실행합니다(SPEC-gitops "아침·밤 순서" 3번). 여러 번 실행해도 결과가 같습니다.
# 키는 Secrets Manager(ai-care/argocd/repo-key)에서 바로 클러스터로 갑니다. Git·Terraform state에 남지 않습니다.
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
CLUSTER="${CLUSTER_NAME:-ai-care}"
REPO_URL="git@github.com:carenote-ai/ai-care-deploy.git"
SECRET_ID="ai-care/argocd/repo-key"

# 엉뚱한 클러스터에 넣지 않도록 현재 kubectl 대상이 우리 클러스터인지 확인합니다.
context="$(kubectl config current-context)"
if [[ "$context" != *":cluster/${CLUSTER}" ]]; then
  echo "현재 kubectl 대상이 ${CLUSTER} 클러스터가 아닙니다: ${context}" >&2
  echo "먼저 실행: aws eks update-kubeconfig --name ${CLUSTER} --region ${REGION}" >&2
  exit 1
fi

key="$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text)"
if [[ "$key" != *"PRIVATE KEY"* ]]; then
  echo "${SECRET_ID} 값이 SSH 개인 키 형식이 아닙니다." >&2
  exit 1
fi

# 키를 명령 인자(--from-literal)로 넘기면 ps에 보이므로 파일 디스크립터로 넘깁니다.
kubectl -n argocd create secret generic ai-care-deploy-repo \
  --from-literal=type=git \
  --from-literal=url="$REPO_URL" \
  --from-file=sshPrivateKey=<(printf '%s\n' "$key") \
  --dry-run=client -o yaml \
  | kubectl label --local -f - argocd.argoproj.io/secret-type=repository -o yaml \
  | kubectl apply -f -

echo "ArgoCD 저장소 키를 넣었습니다. 루트 앱이 몇 분 안에 동기화를 시작합니다."
