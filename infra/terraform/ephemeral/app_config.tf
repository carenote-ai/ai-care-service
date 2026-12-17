# 앱·Loki가 읽는 AWS 주소(SPEC-apps 결정 3). 큐 URL·버킷 이름에 계정 ID가 들어가 ai-care-deploy에 적지 않고,
# 아침마다 persistent output에서 읽어 만듭니다. 키는 환경변수 이름 그대로입니다.

provider "kubernetes" {
  host                   = module.eks.cluster_endpoint
  cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
  exec {
    api_version = "client.authentication.k8s.io/v1beta1"
    command     = "aws"
    args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name, "--region", var.region]
  }
}

# ConfigMap을 ArgoCD보다 먼저 만들려고 네임스페이스도 여기서 만듭니다.
# ai-care-deploy의 namespaces 앱이 같은 이름을 그대로 이어받고(라벨·annotation 추가), 밤에는 루트 앱 삭제로 먼저 지워집니다.
resource "kubernetes_namespace_v1" "this" {
  for_each = toset(["app", "monitoring", "ml"])

  metadata {
    name = each.key
  }

  lifecycle {
    ignore_changes = [metadata[0].labels, metadata[0].annotations]
  }

  # 접근 권한보다 먼저 지워지게(argocd.tf helm_release.argocd와 같은 이유)
  depends_on = [module.eks, aws_eks_access_policy_association.admin]
}

resource "kubernetes_config_map_v1" "aws_endpoints" {
  metadata {
    name      = "aws-endpoints"
    namespace = kubernetes_namespace_v1.this["app"].metadata[0].name
  }

  data = {
    SQS_EMERGENCY_QUEUE_URL = local.p.sqs_queue_urls.emergency
    SQS_EMERGENCY_DLQ_URL   = local.p.sqs_queue_urls.emergency_dlq
    SQS_REPORT_QUEUE_URL    = local.p.sqs_queue_urls.report
    S3_BUCKET               = local.p.s3_buckets.data
    # fe nginx가 APK를 받아 오는 S3 주소(virtual-hosted 방식)
    APK_BUCKET_HOST = "${local.p.apk_bucket_name}.s3.${var.region}.amazonaws.com"
    # API가 섀도 모델 presigned URL을 만들 버킷(#634). 객체 키는 models/fall-shadow/<sha256>.onnx
    SHADOW_MODEL_BUCKET = local.p.apk_bucket_name
    # ElastiCache Valkey primary 주소(elasticache.tf). 앱은 REDIS_URL=rediss://:$(REDIS_PASSWORD)@$(REDIS_HOST):6379 로 조립
    REDIS_HOST = aws_elasticache_replication_group.redis.primary_endpoint_address
  }
}

# Loki 로그 버킷. Loki가 -config.expand-env=true로 설정 파일의 ${S3_OBS_BUCKET}을 이 값으로 바꿉니다.
resource "kubernetes_config_map_v1" "monitoring_aws_endpoints" {
  metadata {
    name      = "aws-endpoints"
    namespace = kubernetes_namespace_v1.this["monitoring"].metadata[0].name
  }

  data = {
    S3_OBS_BUCKET = local.p.s3_buckets.obs
  }
}

# MLflow 서버의 아티팩트 저장 위치(SPEC-ml-filter, #774). models 버킷의 mlflow/ 아래만 씁니다(IAM mlflow 역할과 같은 범위).
resource "kubernetes_config_map_v1" "ml_aws_endpoints" {
  metadata {
    name      = "aws-endpoints"
    namespace = kubernetes_namespace_v1.this["ml"].metadata[0].name
  }

  data = {
    MLFLOW_ARTIFACTS_DESTINATION = "s3://${local.p.s3_buckets.models}/mlflow"
  }
}
