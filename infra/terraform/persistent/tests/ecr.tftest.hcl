# ECR 저장소 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

mock_provider "aws" {
  # 정책 JSON은 mock이 임의 문자열을 만들어 IAM 검증에 걸리므로 빈 객체로 고정합니다.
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
}

variables {
  domain_name = "example.com"
}

run "ecr_repositories" {
  command = plan

  assert {
    condition     = toset(keys(aws_ecr_repository.this)) == toset(["fe", "api", "worker", "dlq-handler", "ml"])
    error_message = "빌드 이미지 ECR 저장소는 fe·api·worker·dlq-handler·ml 5개여야 합니다."
  }

  assert {
    condition     = alltrue([for r in values(aws_ecr_repository.this) : r.image_tag_mutability == "IMMUTABLE"])
    error_message = "모든 ECR 저장소는 태그가 IMMUTABLE이어야 합니다."
  }

  assert {
    condition     = alltrue([for r in values(aws_ecr_repository.this) : r.image_scanning_configuration[0].scan_on_push])
    error_message = "모든 ECR 저장소는 푸시 시 스캔이 켜져 있어야 합니다."
  }
}

run "ecr_pull_through_cache" {
  command = plan

  assert {
    condition = (
      aws_ecr_pull_through_cache_rule.this["docker-hub"].upstream_registry_url == "registry-1.docker.io" &&
      aws_ecr_pull_through_cache_rule.this["ghcr"].upstream_registry_url == "ghcr.io"
    )
    error_message = "pull-through 캐시 규칙은 docker-hub, ghcr 두 개여야 합니다."
  }

  # ECR 제약: 원본 자격 증명 비밀은 ecr-pullthroughcache/ 이름, AWS 관리형 키(고객 관리형 KMS 키 불가)
  assert {
    condition = alltrue([
      for s in values(aws_secretsmanager_secret.ecr_cache) :
      startswith(s.name, "ecr-pullthroughcache/") && s.kms_key_id == null
    ])
    error_message = "pull-through 자격 증명 비밀은 ecr-pullthroughcache/ 로 시작하고 kms_key_id 를 지정하지 않아야 합니다."
  }

  assert {
    condition     = toset(keys(aws_ecr_repository.cache)) == toset(["docker-hub/vllm/vllm-openai", "ghcr/berriai/litellm-non_root"])
    error_message = "캐시 저장소는 vLLM, LiteLLM 두 개여야 합니다."
  }
}

run "sec02_ecr_read" {
  command = plan

  # 받기 권한은 앱 저장소 4개로만 제한(ml·캐시 저장소 제외)
  assert {
    condition     = toset(local.sec02_ecr_repos) == toset(["fe", "api", "worker", "dlq-handler"]) && aws_iam_user_policy.sec02_ecr_read.user == "sec02"
    error_message = "sec02 ECR 읽기는 앱 저장소 4개로 제한하고 sec02 에만 붙여야 합니다."
  }
}
