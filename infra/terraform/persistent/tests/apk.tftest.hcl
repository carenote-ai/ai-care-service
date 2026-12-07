# APK 배포 시험. mock provider로 plan만 돌립니다.

mock_provider "aws" {
  alias = "us_east_1"
}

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

variables {
  domain_name = "example.com"
}

run "apk_download" {
  command = plan

  assert {
    condition     = output.app_download_url == "https://download.example.com/care-app/latest.apk"
    error_message = "APP_DOWNLOAD_URL은 https://download.<도메인>/care-app/latest.apk 여야 합니다."
  }

  # 버킷은 비공개로 두고 CloudFront만 읽습니다.
  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.apk.block_public_acls,
      aws_s3_bucket_public_access_block.apk.block_public_policy,
      aws_s3_bucket_public_access_block.apk.ignore_public_acls,
      aws_s3_bucket_public_access_block.apk.restrict_public_buckets,
    ])
    error_message = "APK 버킷의 퍼블릭 액세스 차단 4개는 모두 true여야 합니다."
  }

  assert {
    condition     = aws_cloudfront_distribution.apk.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https"
    error_message = "APK 주소는 HTTPS로만 받아야 합니다."
  }

  assert {
    condition     = aws_acm_certificate.apk.domain_name == "download.example.com"
    error_message = "인증서는 download.<도메인> 하나만 담아야 합니다."
  }
}
