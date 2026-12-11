# NAT 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

mock_provider "aws" {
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

# 영구 묶음 출력값은 가짜 값으로 넣습니다(계정 ID 등 실제 값은 쓰지 않습니다).
override_data {
  target = data.terraform_remote_state.persistent
  values = {
    outputs = {
      vpc_id                = "vpc-test"
      private_subnet_ids    = ["subnet-priv-a", "subnet-priv-c"]
      app_az                = "ap-northeast-2a"
      app_private_subnet_id = "subnet-priv-a"
      sqs_queue_urls = {
        emergency     = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-emergency"
        emergency_dlq = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-emergency-dlq"
        report        = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-report"
        report_dlq    = "https://sqs.ap-northeast-2.amazonaws.com/123456789012/ai-care-report-dlq"
      }
      s3_buckets        = { data = "ai-care-data-test", models = "ai-care-models-test", obs = "ai-care-obs-test" }
      apk_bucket_name   = "ai-care-apk-test"
      public_subnet_ids = ["subnet-pub-a", "subnet-pub-c"]
      pod_role_arns = {
        "api"                = "arn:aws:iam::123456789012:role/test-api"
        "worker-emergency"   = "arn:aws:iam::123456789012:role/test-worker-emergency"
        "worker-regular"     = "arn:aws:iam::123456789012:role/test-worker-regular"
        "dlq-handler"        = "arn:aws:iam::123456789012:role/test-dlq-handler"
        "report-cronjob"     = "arn:aws:iam::123456789012:role/test-report-cronjob"
        "keda-operator"      = "arn:aws:iam::123456789012:role/test-keda-operator"
        "litellm"            = "arn:aws:iam::123456789012:role/test-litellm"
        "vllm"               = "arn:aws:iam::123456789012:role/test-vllm"
        "model-upload"       = "arn:aws:iam::123456789012:role/test-model-upload"
        "external-secrets"   = "arn:aws:iam::123456789012:role/test-external-secrets"
        "observability-obs"  = "arn:aws:iam::123456789012:role/test-observability-obs"
        "grafana"            = "arn:aws:iam::123456789012:role/test-grafana"
        "external-dns"       = "arn:aws:iam::123456789012:role/test-external-dns"
        "lb-controller"      = "arn:aws:iam::123456789012:role/test-lb-controller"
        "ebs-csi-controller" = "arn:aws:iam::123456789012:role/test-ebs-csi-controller"
      }
      github_terraform_role_arn = "arn:aws:iam::123456789012:role/test-github-terraform"
      private_route_table_ids   = ["rtb-a", "rtb-c"]
    }
  }
}

# 서브넷 두 개의 AZ를 다르게 둬서, app AZ 서브넷을 고르는 로직을 확인합니다.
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

run "nat" {
  command = plan

  assert {
    condition     = aws_nat_gateway.this.subnet_id == "subnet-pub-a"
    error_message = "NAT Gateway는 app AZ의 public 서브넷(subnet-pub-a)에 있어야 합니다."
  }

  assert {
    condition     = length(aws_route.private_nat) == 2
    error_message = "private 라우트 테이블 2개마다 NAT 경로가 하나씩 있어야 합니다."
  }

  assert {
    condition     = alltrue([for r in aws_route.private_nat : r.destination_cidr_block == "0.0.0.0/0"])
    error_message = "NAT 경로의 목적지는 0.0.0.0/0이어야 합니다."
  }
}
