# ArgoCD·루트 앱 시험. AWS·클러스터를 호출하지 않고 mock provider로 plan만 돌립니다.

mock_provider "aws" {
  # ElastiCache AUTH 토큰(ephemeral). mock 의 임의 문자열은 길이 검증(16~128자)에 걸리므로 고정합니다.
  mock_ephemeral "aws_secretsmanager_secret_version" {
    defaults = {
      secret_string = "0123456789abcdef0123456789abcdef"
    }
  }
  # 모듈이 읽는 데이터 소스는 mock이 만든 임의 문자열이 검증에 걸리므로 값을 고정합니다.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
      arn        = "arn:aws:iam::123456789012:user/test"
    }
  }
  mock_data "aws_iam_session_context" {
    defaults = {
      issuer_arn = "arn:aws:iam::123456789012:user/test"
    }
  }
}
mock_provider "tls" {}
mock_provider "kubernetes" {}
mock_provider "time" {}
mock_provider "cloudinit" {}
mock_provider "helm" {}

override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = "123456789012"
  }
}

override_data {
  target = data.terraform_remote_state.persistent
  values = {
    outputs = {
      vpc_id                = "vpc-test"
      private_subnet_ids    = ["subnet-priv-a", "subnet-priv-c"]
      public_subnet_ids     = ["subnet-pub-a", "subnet-pub-c"]
      app_az                = "ap-northeast-2a"
      azs                   = ["ap-northeast-2a", "ap-northeast-2c"]
      app_private_subnet_id = "subnet-priv-a"
      sqs_queue_urls = {
        emergency     = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-emergency"
        emergency_dlq = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-emergency-dlq"
        report        = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-report"
        report_dlq    = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-report-dlq"
      }
      s3_buckets      = { data = "ai-care-data-test", models = "ai-care-models-test", obs = "ai-care-obs-test" }
      apk_bucket_name = "ai-care-apk-test"
      pod_role_arns = {
        "api"                = "arn:aws:iam::123456789012:role/test-api"
        "worker-emergency"   = "arn:aws:iam::123456789012:role/test-worker-emergency"
        "worker-regular"     = "arn:aws:iam::123456789012:role/test-worker-regular"
        "dlq-handler"        = "arn:aws:iam::123456789012:role/test-dlq-handler"
        "report-cronjob"     = "arn:aws:iam::123456789012:role/test-report-cronjob"
        "keda-operator"      = "arn:aws:iam::123456789012:role/test-keda-operator"
        "litellm"            = "arn:aws:iam::123456789012:role/test-litellm"
        "vllm"               = "arn:aws:iam::123456789012:role/test-vllm"
        "external-secrets"   = "arn:aws:iam::123456789012:role/test-external-secrets"
        "observability-obs"  = "arn:aws:iam::123456789012:role/test-observability-obs"
        "grafana"            = "arn:aws:iam::123456789012:role/test-grafana"
        "mlflow"             = "arn:aws:iam::123456789012:role/test-mlflow"
        "external-dns"       = "arn:aws:iam::123456789012:role/test-external-dns"
        "lb-controller"      = "arn:aws:iam::123456789012:role/test-lb-controller"
        "ebs-csi-controller" = "arn:aws:iam::123456789012:role/test-ebs-csi-controller"
      }
      github_terraform_role_arn = "arn:aws:iam::123456789012:role/test-github-terraform"
      private_route_table_ids   = ["rtb-a", "rtb-c"]
    }
  }
}

override_data {
  target = data.aws_subnet.public["subnet-pub-a"]
  values = {
    id                = "subnet-pub-a"
    availability_zone = "ap-northeast-2a"
  }
}

override_data {
  target = data.aws_subnet.public["subnet-pub-c"]
  values = {
    id                = "subnet-pub-c"
    availability_zone = "ap-northeast-2c"
  }
}


run "argocd_and_root_app" {
  command = plan

  # 차트 버전을 정확히 고정합니다(인프라 3.14).
  assert {
    condition     = helm_release.argocd.version == "10.20.4" && helm_release.argocd_apps.version == "2.0.10"
    error_message = "ArgoCD 차트 버전이 고정값과 다릅니다."
  }

  assert {
    condition     = helm_release.argocd.namespace == "argocd" && helm_release.argocd_apps.namespace == "argocd"
    error_message = "ArgoCD는 argocd 네임스페이스에 설치해야 합니다."
  }

  # 루트 앱은 ai-care-deploy의 root/eks, main을 자동 동기화합니다.
  assert {
    condition = (
      yamldecode(helm_release.argocd_apps.values[0]).applications.root.source.repoURL == "https://github.com/carenote-ai/ai-care-deploy.git" &&
      yamldecode(helm_release.argocd_apps.values[0]).applications.root.source.path == "root/eks" &&
      yamldecode(helm_release.argocd_apps.values[0]).applications.root.source.targetRevision == "main" &&
      yamldecode(helm_release.argocd_apps.values[0]).applications.root.syncPolicy.automated.selfHeal
    )
    error_message = "루트 앱이 ai-care-deploy root/eks(main) 자동 동기화가 아닙니다."
  }

  # 저장소 읽기 키는 Terraform으로 넣지 않습니다(state에 비밀이 남지 않게).
  assert {
    condition     = !can(yamldecode(helm_release.argocd.values[0]).configs.repositories)
    error_message = "저장소 키를 Terraform 값으로 넣으면 안 됩니다."
  }

  # dex·notifications는 끄고, 서버는 외부에 노출하지 않습니다(인프라 3.13).
  assert {
    condition = (
      !yamldecode(helm_release.argocd.values[0]).dex.enabled &&
      !yamldecode(helm_release.argocd.values[0]).notifications.enabled &&
      !can(yamldecode(helm_release.argocd.values[0]).server.service.type)
    )
    error_message = "ArgoCD 구성이 스펙과 다릅니다."
  }
}

run "argocd_ingress_in_gitops" {
  command = plan

  # 웹 화면 주소는 유지하고, Ingress는 ai-care-deploy argocd-ingress 앱이 만듭니다.
  # helm이 같은 Ingress를 또 만들면 밤 삭제가 못 지워 멈춥니다(12/11 infra-down).
  assert {
    condition = (
      yamldecode(helm_release.argocd.values[0]).global.domain == "argocd.carenote-ai.cloud" &&
      !can(yamldecode(helm_release.argocd.values[0]).server.ingress)
    )
    error_message = "ArgoCD Ingress는 helm 값이 아니라 ai-care-deploy argocd-ingress 앱에서 만듭니다."
  }
}

# 앱이 읽는 AWS 주소 ConfigMap(SPEC-apps 결정 3): 키가 환경변수 이름 그대로, 값은 persistent output
run "aws_endpoints" {
  command = plan

  assert {
    condition = (
      kubernetes_config_map_v1.aws_endpoints.metadata[0].namespace == "app" &&
      kubernetes_config_map_v1.aws_endpoints.data.SQS_EMERGENCY_QUEUE_URL == "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-emergency" &&
      kubernetes_config_map_v1.aws_endpoints.data.S3_BUCKET == "ai-care-data-test" &&
      kubernetes_config_map_v1.aws_endpoints.data.APK_BUCKET_HOST == "ai-care-apk-test.s3.ap-northeast-2.amazonaws.com" &&
      kubernetes_config_map_v1.aws_endpoints.data.SHADOW_MODEL_BUCKET == "ai-care-apk-test"
    )
    error_message = "aws-endpoints ConfigMap 값이 persistent output과 다릅니다."
  }

  assert {
    condition     = toset(keys(kubernetes_config_map_v1.aws_endpoints.data)) == toset(["SQS_EMERGENCY_QUEUE_URL", "SQS_EMERGENCY_DLQ_URL", "SQS_REPORT_QUEUE_URL", "S3_BUCKET", "APK_BUCKET_HOST", "SHADOW_MODEL_BUCKET", "REDIS_HOST"])
    error_message = "aws-endpoints ConfigMap 키가 정한 7개가 아닙니다."
  }

  assert {
    condition     = kubernetes_config_map_v1.monitoring_aws_endpoints.metadata[0].namespace == "monitoring" && kubernetes_config_map_v1.monitoring_aws_endpoints.data.S3_OBS_BUCKET == "ai-care-obs-test"
    error_message = "monitoring aws-endpoints ConfigMap 값이 persistent output과 다릅니다."
  }

  assert {
    condition     = kubernetes_config_map_v1.ml_aws_endpoints.metadata[0].namespace == "ml" && toset(keys(kubernetes_config_map_v1.ml_aws_endpoints.data)) == toset(["MLFLOW_ARTIFACTS_DESTINATION"]) && kubernetes_config_map_v1.ml_aws_endpoints.data.MLFLOW_ARTIFACTS_DESTINATION == "s3://ai-care-models-test/mlflow"
    error_message = "ml aws-endpoints ConfigMap은 MLflow 아티팩트 위치(models 버킷 mlflow/) 하나만 담습니다."
  }
}
