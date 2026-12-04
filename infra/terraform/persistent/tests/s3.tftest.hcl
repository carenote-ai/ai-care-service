# S3 버킷 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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

# dns.tf의 import는 mock provider로 가져올 수 없어 가짜 영역으로 대신합니다.
override_resource {
  target = aws_route53_zone.main
  values = {
    zone_id = "Z0000000000000000000"
  }
}

# ses.tf의 import도 같은 이유로 가짜 값으로 대신합니다.
override_resource {
  target = aws_sesv2_email_identity.domain
  values = {
    dkim_signing_attributes = { tokens = ["token0", "token1", "token2"] }
  }
}

override_resource {
  target = aws_route53_record.ses_dkim
}

override_resource {
  target = aws_route53_record.dmarc
}


# 계정 ID를 고정해 버킷 이름을 확인할 수 있게 합니다.
override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = "123456789012"
  }
}

variables {
  domain_name = "example.com"
}

run "s3_buckets" {
  command = plan

  assert {
    condition     = aws_s3_bucket.data.bucket == "ai-care-data-123456789012" && aws_s3_bucket.models.bucket == "ai-care-models-123456789012" && aws_s3_bucket.obs.bucket == "ai-care-obs-123456789012"
    error_message = "버킷 이름은 ai-care-<용도>-<계정 ID> 형식이어야 합니다."
  }

  # 퍼블릭 액세스 차단 4개: 세 버킷 모두 true
  assert {
    condition = alltrue([
      for b in [aws_s3_bucket_public_access_block.data, aws_s3_bucket_public_access_block.models, aws_s3_bucket_public_access_block.obs] :
      b.block_public_acls && b.block_public_policy && b.ignore_public_acls && b.restrict_public_buckets
    ])
    error_message = "세 버킷 모두 퍼블릭 액세스 차단 4개가 true여야 합니다."
  }

  assert {
    condition = alltrue([
      for o in [aws_s3_bucket_ownership_controls.data, aws_s3_bucket_ownership_controls.models, aws_s3_bucket_ownership_controls.obs] :
      tolist(o.rule)[0].object_ownership == "BucketOwnerEnforced"
    ])
    error_message = "모든 버킷의 소유권은 BucketOwnerEnforced여야 합니다."
  }
}

run "data_bucket_encryption_and_versioning" {
  command = plan

  assert {
    condition     = tolist(tolist(aws_s3_bucket_server_side_encryption_configuration.data.rule)[0].apply_server_side_encryption_by_default)[0].sse_algorithm == "aws:kms"
    error_message = "data 버킷은 SSE-KMS여야 합니다."
  }

  assert {
    condition     = aws_s3_bucket_versioning.data.versioning_configuration[0].status == "Enabled"
    error_message = "data 버킷은 버전 관리가 켜져 있어야 합니다."
  }

  assert {
    condition = alltrue([
      tolist(tolist(aws_s3_bucket_server_side_encryption_configuration.models.rule)[0].apply_server_side_encryption_by_default)[0].sse_algorithm == "AES256",
      tolist(tolist(aws_s3_bucket_server_side_encryption_configuration.obs.rule)[0].apply_server_side_encryption_by_default)[0].sse_algorithm == "AES256",
    ])
    error_message = "models·obs 버킷은 SSE-S3(AES256)여야 합니다."
  }
}

run "lifecycle_rules" {
  command = plan

  # obs: 14일 뒤 삭제
  assert {
    condition     = anytrue([for r in aws_s3_bucket_lifecycle_configuration.obs.rule : try(tolist(r.expiration)[0].days, 0) == 14])
    error_message = "obs 버킷에는 14일 뒤 삭제 규칙이 있어야 합니다."
  }

  # data: tmp/video/ 1일 삭제
  assert {
    condition     = anytrue([for r in aws_s3_bucket_lifecycle_configuration.data.rule : try(tolist(r.expiration)[0].days, 0) == 1 && try(tolist(r.filter)[0].prefix, "") == "tmp/video/"])
    error_message = "data 버킷에는 tmp/video/ 1일 뒤 삭제 규칙이 있어야 합니다."
  }

  # data: 이전 버전 30일
  assert {
    condition     = anytrue([for r in aws_s3_bucket_lifecycle_configuration.data.rule : try(tolist(r.noncurrent_version_expiration)[0].noncurrent_days, 0) == 30])
    error_message = "data 버킷에는 이전 버전 30일 보관 규칙이 있어야 합니다."
  }

  # data: PDF 원본 경로의 이전 버전 1일
  assert {
    condition     = anytrue([for r in aws_s3_bucket_lifecycle_configuration.data.rule : try(tolist(r.noncurrent_version_expiration)[0].noncurrent_days, 0) == 1 && try(tolist(r.filter)[0].prefix, "") == var.pdf_original_prefix])
    error_message = "PDF 원본 경로의 이전 버전은 1일만 보관해야 합니다."
  }

  # 세 버킷 모두 미완료 멀티파트 업로드 7일 뒤 정리
  assert {
    condition = alltrue([
      anytrue([for r in aws_s3_bucket_lifecycle_configuration.data.rule : try(tolist(r.abort_incomplete_multipart_upload)[0].days_after_initiation, 0) == 7]),
      anytrue([for r in aws_s3_bucket_lifecycle_configuration.models.rule : try(tolist(r.abort_incomplete_multipart_upload)[0].days_after_initiation, 0) == 7]),
      anytrue([for r in aws_s3_bucket_lifecycle_configuration.obs.rule : try(tolist(r.abort_incomplete_multipart_upload)[0].days_after_initiation, 0) == 7]),
    ])
    error_message = "세 버킷 모두 미완료 멀티파트 업로드를 7일 뒤 정리해야 합니다."
  }
}
