# Pod Identity 연결 (인프라 3.17).
# 역할은 영구 묶음에 있고, 여기서는 "이 네임스페이스의 이 ServiceAccount = 이 역할" 연결만 매일 다시 만듭니다.
# ServiceAccount 이름은 gitops 모듈의 차트 값·매니페스트가 이 표를 따릅니다. 바꾸면 양쪽을 같이 바꿉니다.
# ebs-csi-controller는 애드온 설정(eks.tf)에서 연결합니다.
locals {
  pod_identity = {
    "app/api"                               = "api"
    "app/worker-emergency"                  = "worker-emergency"
    "app/worker-regular"                    = "worker-regular"
    "app/dlq-handler"                       = "dlq-handler"
    "app/report-cronjob"                    = "report-cronjob"
    "llm/litellm"                           = "litellm"
    "llm/vllm"                              = "vllm"
    "platform/keda-operator"                = "keda-operator"
    "platform/external-secrets"             = "external-secrets"
    "platform/external-dns"                 = "external-dns"
    "platform/aws-load-balancer-controller" = "lb-controller"
    "monitoring/loki"                       = "observability-obs"
    "monitoring/tempo"                      = "observability-obs"
    "monitoring/grafana"                    = "grafana"
    "ml/mlflow"                             = "mlflow" # SPEC-ml-filter 4.1. 학습·섀도 Job은 역할 없음
  }
}

resource "aws_eks_pod_identity_association" "this" {
  for_each = local.pod_identity

  cluster_name    = module.eks.cluster_name
  namespace       = split("/", each.key)[0]
  service_account = split("/", each.key)[1]
  role_arn        = local.p.pod_role_arns[each.value]
}
