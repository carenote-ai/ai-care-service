# ECR 저장소 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

# apk.tf의 us-east-1 공급자도 mock으로 둡니다.
mock_provider "aws" {
  alias = "us_east_1"
}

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
    condition     = length(aws_ecr_repository.this) == 5
    error_message = "ECR 저장소는 5개여야 합니다."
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
