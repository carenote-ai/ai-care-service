mock_provider "aws" {
  override_during = plan
}

override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = "123456789012"
  }
}

variables {
  admin_principal_arns = [
    "arn:aws:iam::123456789012:user/infra-admin",
    "arn:aws:iam::123456789012:role/github-terraform",
  ]
}

run "state_bucket_is_secured" {
  command = plan

  assert {
    condition     = aws_s3_bucket.state.bucket == "ai-care-tfstate-123456789012"
    error_message = "버킷 이름이 계정 ID로 만들어져야 합니다."
  }

  assert {
    condition     = aws_s3_bucket_versioning.state.versioning_configuration[0].status == "Enabled"
    error_message = "버전 관리가 켜져 있어야 합니다."
  }

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.state.block_public_acls,
      aws_s3_bucket_public_access_block.state.block_public_policy,
      aws_s3_bucket_public_access_block.state.ignore_public_acls,
      aws_s3_bucket_public_access_block.state.restrict_public_buckets,
    ])
    error_message = "퍼블릭 액세스 차단 4개가 모두 true여야 합니다."
  }

  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.state.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "aws:kms"
    error_message = "SSE-KMS여야 합니다."
  }

  assert {
    condition     = aws_kms_key.state.enable_key_rotation
    error_message = "KMS 키 회전이 켜져 있어야 합니다."
  }
}

# 버킷 ARN이 apply 전에는 모르는 값이라 data source의 json은 plan에서 확인할 수 없습니다.
# 대신 정책 문서의 입력(조건)을 확인합니다.
run "policy_denies_non_admins_except_root" {
  command = plan

  assert {
    condition = contains(
      [for c in data.aws_iam_policy_document.state_bucket.statement[1].condition : c.test],
      "ArnNotLike",
    )
    error_message = "허용 목록 밖 주체 거부는 ArnNotLike 조건이어야 합니다."
  }

  assert {
    condition = contains(
      flatten([for c in data.aws_iam_policy_document.state_bucket.statement[1].condition : tolist(c.values)]),
      "arn:aws:iam::123456789012:root",
    )
    error_message = "계정 루트가 예외 목록에 있어야 합니다."
  }

  assert {
    condition     = one([for c in data.aws_iam_policy_document.state_bucket.statement[0].condition : c.variable]) == "aws:SecureTransport"
    error_message = "HTTPS가 아닌 요청을 거부해야 합니다."
  }
}
