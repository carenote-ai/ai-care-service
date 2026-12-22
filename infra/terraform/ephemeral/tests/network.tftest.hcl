# NAT 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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

# 영구 묶음 출력값은 가짜 값으로 넣습니다(계정 ID 등 실제 값은 쓰지 않습니다).
override_data {
  target = data.terraform_remote_state.persistent
  values = {
    outputs = {
      vpc_id                = "vpc-test"
      private_subnet_ids    = ["subnet-priv-a", "subnet-priv-c"]
      app_az                = "ap-northeast-2a"
      azs                   = ["ap-northeast-2a", "ap-northeast-2c"]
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

  # NAT ID는 만들어져야 정해지므로, 같은 AZ끼리 이어졌는지 보려고 plan 단계에서 값을 줍니다.
  override_resource {
    target          = aws_nat_gateway.this["ap-northeast-2a"]
    override_during = plan
    values          = { id = "nat-a" }
  }

  override_resource {
    target          = aws_nat_gateway.this["ap-northeast-2c"]
    override_during = plan
    values          = { id = "nat-c" }
  }

  assert {
    condition = (
      { for az, n in aws_nat_gateway.this : az => n.subnet_id } ==
      { "ap-northeast-2a" = "subnet-pub-a", "ap-northeast-2c" = "subnet-pub-c" }
    )
    error_message = "NAT Gateway는 AZ마다 하나씩, 그 AZ의 public 서브넷에 있어야 합니다."
  }

  assert {
    condition = (
      { for az, r in aws_route.private_nat : az => r.route_table_id } ==
      { "ap-northeast-2a" = "rtb-a", "ap-northeast-2c" = "rtb-c" }
    )
    error_message = "private 라우트 테이블마다 NAT 경로가 하나씩 있어야 합니다."
  }

  assert {
    condition = (
      { for az, r in aws_route.private_nat : az => r.nat_gateway_id } ==
      { "ap-northeast-2a" = "nat-a", "ap-northeast-2c" = "nat-c" }
    )
    error_message = "private 라우트는 같은 AZ의 NAT로 가야 합니다."
  }

  assert {
    condition     = alltrue([for r in aws_route.private_nat : r.destination_cidr_block == "0.0.0.0/0"])
    error_message = "NAT 경로의 목적지는 0.0.0.0/0이어야 합니다."
  }
}

# ElastiCache Valkey(인프라 3.9·3.18, 12/15): primary 는 app AZ, replica 는 다른 AZ, 자동 장애 조치, TLS·AUTH
run "elasticache" {
  command = plan

  assert {
    condition     = aws_elasticache_replication_group.redis.preferred_cache_cluster_azs == tolist(["ap-northeast-2a", "ap-northeast-2c"])
    error_message = "primary 는 app AZ(2a), replica 는 다른 AZ(2c)에 있어야 합니다."
  }

  assert {
    condition = (
      aws_elasticache_replication_group.redis.engine == "valkey" &&
      aws_elasticache_replication_group.redis.num_cache_clusters == 2 &&
      aws_elasticache_replication_group.redis.automatic_failover_enabled &&
      aws_elasticache_replication_group.redis.multi_az_enabled
    )
    error_message = "Valkey 2노드 자동 장애 조치(Multi-AZ)여야 합니다."
  }

  assert {
    condition     = aws_elasticache_replication_group.redis.transit_encryption_enabled && aws_elasticache_replication_group.redis.at_rest_encryption_enabled
    error_message = "AUTH 를 쓰려면 전송 중 암호화가 켜져 있어야 하고, 저장 암호화도 켭니다."
  }

  assert {
    condition     = aws_elasticache_subnet_group.redis.subnet_ids == toset(["subnet-priv-a", "subnet-priv-c"])
    error_message = "서브넷 그룹은 private 서브넷 두 개여야 합니다."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.redis_from_nodes.from_port == 6379 && aws_vpc_security_group_ingress_rule.redis_from_nodes.to_port == 6379
    error_message = "ElastiCache 는 6379 만 열어야 합니다."
  }
}
