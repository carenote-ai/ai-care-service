#!/usr/bin/env bash
# 아침 시작을 순서대로 한 번에 합니다(SPEC-gitops "아침·밤 순서"). teardown.sh 의 반대이고, 나중에 ci 모듈 워크플로가 --yes 로 그대로 부릅니다.
#   1. RDS 시작(이미 켜져 있거나 켜지는 중이면 건너뜀). 기다리지 않음: db-init·Grafana 는 재시도로 기다림
#   2. terraform apply(ephemeral): 클러스터 → ArgoCD → 루트 앱
#   3. ArgoCD 저장소 자격 증명(argocd-repo-secret.sh)
#   4. 모든 앱이 Synced/Healthy 가 될 때까지 기다림(20분). 시간이 넘어도 실패로 끝내지 않고 남은 앱을 보여 줌
# 여러 번 실행해도 결과가 같으므로 중간에 멈추면 다시 실행합니다.
#
# 사용: infra/scripts/morning.sh [--yes]
#   --yes  terraform apply 확인을 묻지 않음(CI 용)
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
CLUSTER="${CLUSTER_NAME:-ai-care}"
DB_ID="${DB_INSTANCE_ID:-ai-care}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TF_DIR="$(cd "$SCRIPT_DIR/../terraform/ephemeral" && pwd)"
YES=false
for arg in "$@"; do
  case "$arg" in
    --yes) YES=true ;;
    *) echo "알 수 없는 옵션: $arg" >&2; exit 2 ;;
  esac
done

log() { echo "[$(date +%H:%M:%S)] $*"; }

# 1. RDS 시작
status=$(aws rds describe-db-instances --db-instance-identifier "$DB_ID" --region "$REGION" \
  --query 'DBInstances[0].DBInstanceStatus' --output text)
if [[ "$status" == "stopped" ]]; then
  log "1. RDS 시작"
  aws rds start-db-instance --db-instance-identifier "$DB_ID" --region "$REGION" --query 'DBInstance.DBInstanceStatus' --output text
else
  log "1. RDS 상태가 ${status} 라 시작 요청을 건너뜀"
fi

# 2. terraform apply(ephemeral)
log "2. terraform apply (${TF_DIR})"
if $YES; then
  terraform -chdir="$TF_DIR" apply -auto-approve -input=false
else
  terraform -chdir="$TF_DIR" apply
fi

# 3. ArgoCD 저장소 자격 증명
aws eks update-kubeconfig --name "$CLUSTER" --region "$REGION" >/dev/null
log "3. ArgoCD 저장소 자격 증명"
"$SCRIPT_DIR/argocd-repo-secret.sh"

# 4. 모든 앱 Synced/Healthy 대기
not_ready() {
  kubectl -n argocd get applications --no-headers \
    -o custom-columns=NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status 2>/dev/null \
    | awk '$2!="Synced" || $3!="Healthy"'
}
log "4. ArgoCD 앱 설치 대기(최대 20분)"
start=$SECONDS
while true; do
  apps=$(kubectl -n argocd get applications -o name 2>/dev/null | wc -l | tr -d ' ')
  left=$(not_ready)
  # 루트 앱만 있으면 아직 하위 앱이 안 만들어진 것
  if (( apps > 1 )) && [[ -z "$left" ]]; then
    log "  앱 ${apps}개 모두 Synced/Healthy"
    break
  fi
  if (( SECONDS - start > 1200 )); then
    log "  20분이 지났습니다. 아직 준비 안 된 앱:"
    echo "$left"
    break
  fi
  sleep 30
done

log "완료"
