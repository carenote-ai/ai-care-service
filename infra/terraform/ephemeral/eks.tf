# EKS 클러스터와 애드온. 노드 그룹 정의는 nodes.tf의 local.node_groups입니다.
# 아래 trivy 예외 사유(모두 모듈 내부 리소스에 대한 지적입니다).
# - AWS-0039: Secret 암호화 키를 따로 만들지 않습니다. EKS 1.28+ 기본 봉투 암호화를 쓰며 매일 새로 만드는 클러스터에 KMS 키 비용을 들이지 않습니다(인프라 3.16).
# - AWS-0040, AWS-0041: API 엔드포인트 전체 공개. 접근 IP를 고정할 수 없고 인증은 IAM(Access Entry)이 맡습니다(스펙 열린 질문 4).
# - AWS-0104: 모듈이 만드는 노드 보안 그룹의 전체 아웃바운드. 노드가 이미지를 받고 AWS API를 부르는 데 필요합니다.
# trivy:ignore:AWS-0039
# trivy:ignore:AWS-0040
# trivy:ignore:AWS-0041
# trivy:ignore:AWS-0104
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "21.30.2"

  name               = var.cluster_name
  kubernetes_version = var.kubernetes_version

  vpc_id = local.p.vpc_id
  # 컨트롤 플레인 ENI는 영구 묶음의 private 서브넷 2개에 둡니다.
  subnet_ids = local.p.private_subnet_ids

  # API 엔드포인트는 전체 공개입니다. 접근 허용 IP를 고정할 수 없어(스펙 열린 질문 4)
  # 인증은 IAM(Access Entry)에만 맡깁니다.
  endpoint_public_access = true

  # 인증은 Access Entry만 씁니다. 클러스터 생성자 자동 관리자 권한은 끄고,
  # 관리자 Access Entry는 access.tf에서 따로 만듭니다.
  authentication_mode                      = "API"
  enable_cluster_creator_admin_permissions = false

  # Pod Identity만 쓰므로 IRSA(OIDC provider)는 만들지 않습니다.
  enable_irsa = false

  # 제어부 로그 5종 모두(보안 #900 F7, Trivy AWS-0038). audit·authenticator 는 누가 무엇을 했고 누가 인증했는지
  # 로그 그룹은 persistent logs.tf(밤에 지워지지 않게, 7일 보관). 여기서 만들지 않음
  enabled_log_types           = ["api", "audit", "authenticator", "controllerManager", "scheduler"]
  create_cloudwatch_log_group = false

  # 모듈이 매일 새 KMS 키를 만들지 않게 끕니다. EKS 1.28+는 etcd 데이터를
  # 기본 봉투 암호화로 보호하므로 별도 키가 필요 없습니다(인프라 3.16).
  create_kms_key    = false
  encryption_config = null

  # 애드온 버전은 고정하지 않고 most_recent 기본값을 따릅니다.
  # 클러스터를 매일 새로 만들기 때문에 그 Kubernetes 버전에 맞는 기본 애드온을 쓰는 편이 안전합니다.
  addons = {
    # 노드가 합류하기 전에 네트워크 플러그인과 Pod Identity 에이전트가 먼저 있어야 합니다.
    vpc-cni = {
      before_compute = true
      # NetworkPolicy 를 실제로 적용함(#899·#873). 끄면 정책이 남아 있어도 아무것도 막지 않음
      # 되돌리기: 이 줄을 지우고 apply(정책 기능 끄기). 허용 목록은 ai-care-deploy 각 워크로드의 network-policy.yaml
      configuration_values = jsonencode({ enableNetworkPolicy = "true" })
    }
    eks-pod-identity-agent = {
      before_compute = true
    }
    kube-proxy = {}
    coredns    = {}
    aws-ebs-csi-driver = {
      pod_identity_association = [{
        service_account = "ebs-csi-controller-sa"
        role_arn        = local.p.pod_role_arns["ebs-csi-controller"]
      }]
    }
  }

  eks_managed_node_groups = local.node_groups
}
