# Pod Identity 연결·관리자 접근 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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


run "pod_identity" {
  command = plan

  assert {
    condition     = length(aws_eks_pod_identity_association.this) == 15
    error_message = "Pod Identity 연결은 15개여야 합니다(ebs-csi는 애드온에서 따로 연결)."
  }

  assert {
    condition = alltrue([
      for k, v in aws_eks_pod_identity_association.this :
      v.namespace == split("/", k)[0] && v.service_account == split("/", k)[1]
    ])
    error_message = "연결의 네임스페이스·ServiceAccount가 키와 다릅니다."
  }

  assert {
    condition = (
      aws_eks_pod_identity_association.this["monitoring/loki"].role_arn == "arn:aws:iam::123456789012:role/test-observability-obs" &&
      aws_eks_pod_identity_association.this["monitoring/tempo"].role_arn == "arn:aws:iam::123456789012:role/test-observability-obs" &&
      aws_eks_pod_identity_association.this["platform/aws-load-balancer-controller"].role_arn == "arn:aws:iam::123456789012:role/test-lb-controller" &&
      aws_eks_pod_identity_association.this["app/api"].role_arn == "arn:aws:iam::123456789012:role/test-api"
    )
    error_message = "역할 연결이 스펙 표와 다릅니다."
  }
}

run "cluster_admins" {
  command = plan

  assert {
    condition = toset([for e in aws_eks_access_entry.admin : e.principal_arn]) == toset([
      "arn:aws:iam::123456789012:user/stu01",
      "arn:aws:iam::123456789012:role/test-github-terraform",
    ])
    error_message = "관리자 Access Entry는 stu01과 GitHub Terraform 역할 두 개뿐이어야 합니다."
  }

  assert {
    condition     = alltrue([for a in aws_eks_access_policy_association.admin : endswith(a.policy_arn, "/AmazonEKSClusterAdminPolicy")])
    error_message = "관리자 정책이 아닙니다."
  }
}

run "sec_llm_test_access" {
  command = plan

  # 보안팀은 쿠버네티스 그룹만 받고 클러스터 접근 정책(관리자 등)은 받지 않음
  assert {
    condition = alltrue([
      for e in aws_eks_access_entry.sec_llm_test :
      e.type == "STANDARD" && toset(e.kubernetes_groups) == toset(["sec-llm-portforward"])
    ]) && length(aws_eks_access_entry.sec_llm_test) == 2
    error_message = "보안팀 시험 접근은 sec01·sec02 두 명, 그룹 sec-llm-portforward 만이어야 합니다."
  }
}
