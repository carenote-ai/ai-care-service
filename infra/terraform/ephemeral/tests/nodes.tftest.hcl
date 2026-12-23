# EKS 노드 그룹 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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

run "node_groups" {
  command = plan

  assert {
    condition = (
      local.node_groups.app.instance_types == ["t3.large"] &&
      local.node_groups.app.min_size == 4 &&
      local.node_groups.app.desired_size == 4 &&
      local.node_groups.app.max_size == 4 &&
      local.node_groups.app.subnet_ids == ["subnet-priv-a", "subnet-priv-c"]
    )
    error_message = "app 노드 그룹은 t3.large 4/4/4, 두 AZ의 private 서브넷이어야 합니다."
  }

  assert {
    condition = (
      local.node_groups.gpu.instance_types == ["g5.xlarge"] &&
      local.node_groups.gpu.ami_type == "AL2023_x86_64_NVIDIA" &&
      local.node_groups.gpu.min_size == 0 &&
      local.node_groups.gpu.desired_size == 0 &&
      local.node_groups.gpu.max_size == 1 &&
      local.node_groups.gpu.subnet_ids == ["subnet-priv-a", "subnet-priv-c"] &&
      local.node_groups.gpu.taints.gpu.key == "nvidia.com/gpu" &&
      local.node_groups.gpu.taints.gpu.value == "true" &&
      local.node_groups.gpu.taints.gpu.effect == "NO_SCHEDULE"
    )
    error_message = "gpu 노드 그룹은 g5.xlarge NVIDIA 0/0/1, 두 AZ의 private 서브넷, nvidia.com/gpu taint이어야 합니다."
  }

  assert {
    condition = (
      local.node_groups.gpu.block_device_mappings.xvda.ebs.volume_size >= 100 &&
      local.node_groups.gpu.block_device_mappings.xvda.ebs.encrypted
    )
    error_message = "gpu 노드 루트 디스크는 vLLM 이미지와 가중치가 들어가게 100GB 이상, 암호화여야 합니다."
  }

  assert {
    condition     = local.node_groups.gpu.tags.budget == "gpu"
    error_message = "gpu 노드 그룹에는 비용 집계 태그 budget=gpu가 있어야 합니다."
  }

  assert {
    condition = (
      local.node_groups.media.instance_types == ["t3.medium"] &&
      local.node_groups.media.min_size == 0 &&
      local.node_groups.media.desired_size == 0 &&
      local.node_groups.media.max_size == 1 &&
      local.node_groups.media.subnet_ids == ["subnet-pub-a", "subnet-pub-c"] &&
      local.node_groups.media.taints.media.key == "dedicated" &&
      local.node_groups.media.taints.media.value == "media" &&
      local.node_groups.media.taints.media.effect == "NO_SCHEDULE"
    )
    error_message = "media 노드 그룹은 t3.medium 0/0/1(평소 꺼짐), 두 AZ의 public 서브넷, dedicated=media taint이어야 합니다."
  }

  # 모듈 내부 리소스(launch template 등)는 테스트에서 주소로 읽을 수 없고, 모듈 출력에도
  # launch template 속성이 없습니다. 그래서 모듈에 넘기는 입력값과 모듈 출력(taint, label)으로 확인합니다.
  assert {
    condition = alltrue([
      for g in ["app", "gpu", "media"] : local.node_groups[g].capacity_type == "ON_DEMAND"
    ])
    error_message = "세 노드 그룹 모두 온디맨드여야 합니다."
  }

  assert {
    condition = alltrue([
      for g in ["app", "gpu", "media"] :
      local.node_groups[g].metadata_options.http_put_response_hop_limit == 1 &&
      local.node_groups[g].metadata_options.http_tokens == "required"
    ])
    error_message = "세 노드 그룹 모두 IMDSv2 필수, hop limit 1이어야 합니다."
  }

  assert {
    condition = (
      local.node_groups.media.network_interfaces[0].associate_public_ip_address == true &&
      length(local.node_groups.media.vpc_security_group_ids) == 1 &&
      !contains(keys(local.node_groups.app), "vpc_security_group_ids") &&
      !contains(keys(local.node_groups.gpu), "vpc_security_group_ids")
    )
    error_message = "media 노드만 공인 IP와 media 보안 그룹을 가져야 합니다."
  }

  assert {
    condition = (
      module.eks.eks_managed_node_groups["gpu"].node_group_labels.workload == "gpu" &&
      module.eks.eks_managed_node_groups["media"].node_group_labels.workload == "media" &&
      module.eks.eks_managed_node_groups["app"].node_group_labels.workload == "app"
    )
    error_message = "노드 그룹 label(workload)이 모듈 출력에 반영되어야 합니다."
  }
}

run "media_security_group" {
  command = plan

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.media) == 4
    error_message = "media 보안 그룹 인바운드 규칙은 정확히 4개여야 합니다."
  }

  assert {
    condition = alltrue([
      for r in aws_vpc_security_group_ingress_rule.media : r.from_port != 7880 && r.to_port != 7880
    ])
    error_message = "7880은 열면 안 됩니다."
  }

  assert {
    condition = toset([
      for r in aws_vpc_security_group_ingress_rule.media : "${r.ip_protocol}/${r.from_port}"
    ]) == toset(["tcp/7881", "udp/7882", "tcp/443", "udp/3478"])
    error_message = "허용 포트는 7881/tcp, 7882/udp, 443/tcp, 3478/udp여야 합니다."
  }
}

run "addons" {
  command = plan

  assert {
    condition = (
      length(module.eks.cluster_addons) == 5 &&
      toset(keys(module.eks.cluster_addons)) == toset(["vpc-cni", "eks-pod-identity-agent", "kube-proxy", "coredns", "aws-ebs-csi-driver"])
    )
    error_message = "애드온 5개가 있어야 합니다."
  }

  # NetworkPolicy 를 실제로 적용(#899·#873). 빠지면 정책이 있어도 아무것도 막지 않음
  assert {
    condition     = jsondecode(module.eks.cluster_addons["vpc-cni"].configuration_values).enableNetworkPolicy == "true"
    error_message = "vpc-cni 에 enableNetworkPolicy 가 켜져 있어야 합니다."
  }
}
