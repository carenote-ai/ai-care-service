data "aws_caller_identity" "current" {}

# state 전용 KMS 키. 서비스용 키(persistent)와 분리해, 키 삭제·권한 변경이 state에 번지지 않게 합니다.
resource "aws_kms_key" "state" {
  description             = "ai-care Terraform state 암호화"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "state" {
  name          = "alias/ai-care-tfstate"
  target_key_id = aws_kms_key.state.key_id
}

# 액세스 로그 버킷은 만들지 않습니다(trivy AWS-0089 등).
# state 접근 기록은 CloudTrail로 남기며, 로그 버킷을 또 만들면 그 버킷의 보호·로그가 끝없이 늘어납니다.
# trivy:ignore:AWS-0089
resource "aws_s3_bucket" "state" {
  bucket = "ai-care-tfstate-${data.aws_caller_identity.current.account_id}"

  # state 버킷을 지우면 모든 묶음의 state를 잃으므로 실수 삭제를 막습니다.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket = aws_s3_bucket.state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    bucket_key_enabled = true

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.state.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  # 버전 관리를 켠 뒤 수명주기를 설정해야 하므로 순서를 명시합니다.
  depends_on = [aws_s3_bucket_versioning.state]

  rule {
    id     = "expire-noncurrent-and-multipart"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

data "aws_iam_policy_document" "state_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # 허용 목록 밖의 주체는 모든 s3 액션을 거부합니다.
  # 계정 루트는 예외로 둡니다: admin_principal_arns를 잘못 넣어 모두 잠겨도
  # 루트로 정책을 고칠 수 있어야 하기 때문입니다(루트 없이는 버킷을 복구할 수 없음).
  statement {
    sid       = "DenyNonAdminPrincipals"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values = concat(
        var.admin_principal_arns,
        ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"],
      )
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = data.aws_iam_policy_document.state_bucket.json

  # 퍼블릭 차단 설정과 동시에 적용하면 충돌할 수 있어 순서를 맞춥니다.
  depends_on = [aws_s3_bucket_public_access_block.state]
}
