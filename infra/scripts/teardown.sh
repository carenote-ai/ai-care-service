#!/usr/bin/env bash
# 밤 삭제를 순서대로 한 번에 합니다(SPEC-gitops "아침·밤 순서", 인프라 1.2). 나중에 ci 모듈 워크플로가 --yes 로 그대로 부릅니다.
#   1. 루트 앱 자동 동기화 끔: selfHeal 이 켜져 있으면 지운 하위 앱을 루트 앱이 바로 다시 만듦
#   2. Ingress 를 가진 앱 삭제: LB Controller 가 살아 있을 때 지워야 ALB 가 지워짐
#   3. ALB·대상 그룹·LB Controller 보안 그룹이 0개가 될 때까지 기다림, 남은 Retain PV 의 PVC 삭제
#   4. 루트 앱 삭제(finalizer 로 하위 앱과 리소스까지 지움)
#   5. terraform destroy(ephemeral). 실패하면 노드가 남긴 ENI 를 지우고 한 번 더 함
#   6. RDS 중지(--keep-rds 면 건너뜀)
# 이미 끝난 단계는 건너뛰므로 중간에 멈추면 다시 실행하면 이어서 합니다.
#
# 사용: infra/scripts/teardown.sh [--yes] [--keep-rds]
#   --yes       terraform destroy 확인을 묻지 않음(CI 용)
#   --keep-rds  RDS 를 중지하지 않음(낮에 클러스터만 내릴 때)
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
CLUSTER="${CLUSTER_NAME:-ai-care}"
DB_ID="${DB_INSTANCE_ID:-ai-care}"
TF_DIR="$(cd "$(dirname "$0")/../terraform/ephemeral" && pwd)"
YES=false
KEEP_RDS=false
for arg in "$@"; do
  case "$arg" in
    --yes) YES=true ;;
    --keep-rds) KEEP_RDS=true ;;
    *) echo "알 수 없는 옵션: $arg" >&2; exit 2 ;;
  esac
done

log() { echo "[$(date +%H:%M:%S)] $*"; }

# 시간 제한 안에 조건이 참이 될 때까지 기다림. wait_until <초> <설명> <명령...>
wait_until() {
  local limit=$1 what=$2; shift 2
  local start=$SECONDS
  until "$@"; do
    if (( SECONDS - start > limit )); then
      echo "시간 초과(${limit}초): ${what}" >&2
      return 1
    fi
    sleep 10
  done
}

# LB Controller 가 이 클러스터용으로 만든 ALB·대상 그룹·보안 그룹이 하나도 없으면 참
lbc_resources_gone() {
  local lbs tgs sgs=0
  lbs=$(aws elbv2 describe-load-balancers --region "$REGION" --query 'LoadBalancers[].LoadBalancerArn' --output text)
  tgs=$(aws elbv2 describe-target-groups --region "$REGION" --query 'TargetGroups[].TargetGroupArn' --output text)
  local arns
  arns=$(printf '%s\n%s\n' "$lbs" "$tgs" | tr '\t' '\n' | grep -v '^$' || true)
  local tagged=0
  if [[ -n "$arns" ]]; then
    # describe-tags 는 한 번에 20개까지
    tagged=$(echo "$arns" | xargs -n 20 aws elbv2 describe-tags --region "$REGION" --resource-arns \
      --query "length(TagDescriptions[?Tags[?Key=='elbv2.k8s.aws/cluster' && Value=='${CLUSTER}']])" --output text \
      | awk '{s+=$1} END {print s+0}')
  fi
  sgs=$(aws ec2 describe-security-groups --region "$REGION" \
    --filters "Name=tag:elbv2.k8s.aws/cluster,Values=${CLUSTER}" --query 'length(SecurityGroups)' --output text)
  log "  남은 LB Controller 리소스: ALB·대상 그룹 ${tagged}개, 보안 그룹 ${sgs}개"
  [[ "$tagged" == 0 && "$sgs" == 0 ]]
}

no_applications() {
  [[ -z "$(kubectl -n argocd get applications -o name 2>/dev/null)" ]]
}

# 0. 대상 확인. 클러스터가 이미 없으면 1~4단계를 건너뜀
cluster_up=false
if aws eks describe-cluster --name "$CLUSTER" --region "$REGION" >/dev/null 2>&1; then
  cluster_up=true
  aws eks update-kubeconfig --name "$CLUSTER" --region "$REGION" >/dev/null
  context="$(kubectl config current-context)"
  if [[ "$context" != *":cluster/${CLUSTER}" ]]; then
    echo "현재 kubectl 대상이 ${CLUSTER} 클러스터가 아닙니다: ${context}" >&2
    exit 1
  fi
fi

if $cluster_up && kubectl get crd applications.argoproj.io >/dev/null 2>&1; then
  # 1. 루트 앱 자동 동기화 끔
  if kubectl -n argocd get application root >/dev/null 2>&1; then
    log "1. 루트 앱 자동 동기화 끔"
    kubectl -n argocd patch application root --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}' >/dev/null
  fi

  # 2. Ingress 를 가진 앱 삭제. 앱 이름은 ArgoCD 추적 annotation(<앱>:<그룹>/<종류>:<ns>/<이름>)에서 읽음
  ingress_apps=$(kubectl get ingress -A -o jsonpath='{range .items[*]}{.metadata.annotations.argocd\.argoproj\.io/tracking-id}{"\n"}{end}' \
    | cut -d: -f1 | grep -v '^$' | sort -u || true)
  for app in $ingress_apps; do
    log "2. Ingress 앱 삭제: ${app}"
    kubectl -n argocd delete application "$app" --ignore-not-found --wait --timeout=10m
  done
  if [[ -n "$(kubectl get ingress -A -o name)" ]]; then
    echo "ArgoCD 가 관리하지 않는 Ingress 가 남아 있습니다. 직접 지운 뒤 다시 실행하세요:" >&2
    kubectl get ingress -A >&2
    exit 1
  fi

  # 3. ALB·대상 그룹·보안 그룹 정리 대기(LB Controller 가 지움)
  log "3. LB Controller 가 만든 AWS 리소스 정리 대기"
  wait_until 600 "ALB·대상 그룹·보안 그룹 삭제" lbc_resources_gone

  # 3-1. Retain PV 에 묶인 PVC 삭제. StatefulSet(Prometheus)이 만든 PVC 는 앱을 지워도 남아,
  #      PV 의 pv-protection 때문에 PV 를 가진 앱(monitoring-base)과 루트 앱 삭제가 멈춤(12/7).
  #      Retain 이라 EBS 볼륨과 데이터는 남음
  retain_claims=$(kubectl get pv -o jsonpath='{range .items[?(@.spec.persistentVolumeReclaimPolicy=="Retain")]}{.spec.claimRef.namespace}/{.spec.claimRef.name}{"\n"}{end}')
  for claim in $retain_claims; do
    log "3-1. Retain PV 의 PVC 삭제: ${claim}"
    kubectl -n "${claim%%/*}" delete pvc "${claim#*/}" --ignore-not-found --wait=false
  done

  # 4. 루트 앱 삭제
  if kubectl -n argocd get application root >/dev/null 2>&1; then
    log "4. 루트 앱 삭제(하위 앱 연쇄 삭제)"
    kubectl -n argocd delete application root --wait --timeout=15m
  fi
  wait_until 600 "모든 ArgoCD 앱 삭제" no_applications
else
  log "1~4. 클러스터 또는 ArgoCD 가 없어 건너뜀"
fi

# 5. terraform destroy(ephemeral)
tf_destroy() {
  if $YES; then
    terraform -chdir="$TF_DIR" destroy -auto-approve -input=false
  else
    terraform -chdir="$TF_DIR" destroy
  fi
}

# VPC CNI 가 ENI 를 떼자마자 지우려다 "currently in use" 로 실패하고 노드가 먼저 사라지면, 주인 없는 ENI 가 남아
# 노드 보안 그룹 삭제를 막음(DependencyViolation, 12/22). 이 클러스터의 CNI 가 만들었고 어디에도 붙어 있지 않은 것만 지움
delete_orphan_enis() {
  local enis eni
  enis=$(aws ec2 describe-network-interfaces --region "$REGION" \
    --filters "Name=tag:cluster.k8s.amazonaws.com/name,Values=${CLUSTER}" \
      "Name=tag:eks:eni:owner,Values=amazon-vpc-cni" "Name=status,Values=available" \
    --query 'NetworkInterfaces[].NetworkInterfaceId' --output text)
  for eni in $enis; do
    log "  남은 ENI 삭제: ${eni}"
    aws ec2 delete-network-interface --region "$REGION" --network-interface-id "$eni"
  done
}

log "5. terraform destroy (${TF_DIR})"
if ! tf_destroy; then
  log "5-1. 실패. 노드가 남긴 ENI 를 정리하고 한 번 더 시도"
  delete_orphan_enis
  tf_destroy
fi

# 6. RDS 중지
if $KEEP_RDS; then
  log "6. --keep-rds: RDS 는 그대로 둠"
else
  status=$(aws rds describe-db-instances --db-instance-identifier "$DB_ID" --region "$REGION" \
    --query 'DBInstances[0].DBInstanceStatus' --output text)
  if [[ "$status" == "available" ]]; then
    log "6. RDS 중지"
    aws rds stop-db-instance --db-instance-identifier "$DB_ID" --region "$REGION" --query 'DBInstance.DBInstanceStatus' --output text
  else
    log "6. RDS 상태가 ${status} 라 중지 요청을 건너뜀"
  fi
fi

log "완료"
