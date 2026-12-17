# APK 배포 시험. mock provider로 plan만 돌립니다.

mock_provider "aws" {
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

override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = "123456789012"
  }
}

override_resource {
  target          = aws_s3_bucket.apk
  override_during = plan
  values = {
    arn = "arn:aws:s3:::ai-care-apk-123456789012"
  }
}

variables {
  domain_name = "example.com"
}

run "apk_download" {
  command = plan

  assert {
    condition     = output.app_download_url == "https://example.com/download/care-app/latest.apk"
    error_message = "APP_DOWNLOAD_URL은 https://<도메인>/download/care-app/latest.apk 여야 합니다."
  }

  # 버킷은 비공개로 두고 VPC 엔드포인트 경유 읽기만 허용합니다.
  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.apk.block_public_acls,
      aws_s3_bucket_public_access_block.apk.block_public_policy,
      aws_s3_bucket_public_access_block.apk.ignore_public_acls,
      aws_s3_bucket_public_access_block.apk.restrict_public_buckets,
    ])
    error_message = "APK 버킷의 퍼블릭 액세스 차단 4개는 모두 true여야 합니다."
  }

  # VPC 엔드포인트 익명 읽기는 APK 두 경로만. 버킷 전체(/*)면 클러스터 안 Pod가 models/ 도 읽습니다(#634).
  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.apk_bucket.statement : [
        for r in st.resources : can(regex("/(care-app|detect-app)/\\*$", r))
      ] if st.sid == "AllowReadViaVpce"
    ]))
    error_message = "AllowReadViaVpce는 care-app/*, detect-app/* 만 허용해야 합니다."
  }

  assert {
    condition     = aws_iam_role.github_apk_upload.name == "ai-care-github-apk-upload"
    error_message = "CI 업로드 역할 이름이 바뀌면 APK 워크플로도 고쳐야 합니다."
  }
}
