# S3 버킷 3개 (인프라 3.10). 이름은 ai-care-<용도>-<계정 ID>이며, 계정 ID는 data source에서 읽습니다.

# 액세스 로그 버킷은 만들지 않으므로 로깅 미설정을 무시합니다(trivy AWS-0089).
# 로그 버킷도 같은 보호가 필요해 끝없이 늘어나며, 접근 기록은 CloudTrail로 남깁니다.
# trivy:ignore:AWS-0089
resource "aws_s3_bucket" "data" {
  bucket = "ai-care-data-${data.aws_caller_identity.current.account_id}"

  # 업로드 원본과 보고서가 들어 있어 실수 삭제를 막습니다.
  lifecycle {
    prevent_destroy = true
  }
}

# 가중치는 같은 파일을 다시 올리면 되므로 버전 관리를 쓰지 않습니다(trivy AWS-0090). 로그 버킷도 위와 같은 이유입니다.
# trivy:ignore:AWS-0089
# trivy:ignore:AWS-0090
resource "aws_s3_bucket" "models" {
  bucket = "ai-care-models-${data.aws_caller_identity.current.account_id}"

  # vLLM 가중치(약 45GB)는 다시 받을 수 있지만 내려받는 데 시간이 걸려 실수 삭제를 막습니다.
  lifecycle {
    prevent_destroy = true
  }
}

# 14일 뒤 지우는 관측 데이터라 버전 관리가 필요 없습니다(trivy AWS-0090). 로그 버킷도 위와 같은 이유입니다.
# trivy:ignore:AWS-0089
# trivy:ignore:AWS-0090
resource "aws_s3_bucket" "obs" {
  bucket = "ai-care-obs-${data.aws_caller_identity.current.account_id}"

  # Loki·Tempo 데이터가 들어 있습니다. 14일이 지나면 자동 삭제됩니다.
  lifecycle {
    prevent_destroy = true
  }
}

locals {
  # 공통 설정을 묶는 맵. 키는 버킷 용도 이름입니다.
  buckets = {
    data   = aws_s3_bucket.data
    models = aws_s3_bucket.models
    obs    = aws_s3_bucket.obs
  }
}

# 퍼블릭 액세스 차단 4개와 소유권 설정은 세 버킷 모두에 같은 값으로 겁니다.
# for_each 대신 버킷별로 씁니다. trivy가 for_each의 each.value 참조를 따라가지 못해
# 차단 설정이 없다고 잘못 지적하기 때문입니다.
resource "aws_s3_bucket_public_access_block" "data" {
  bucket = aws_s3_bucket.data.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "models" {
  bucket = aws_s3_bucket.models.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "obs" {
  bucket = aws_s3_bucket.obs.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# 객체 소유권은 버킷 소유자로 고정합니다(ACL을 쓰지 않음).
resource "aws_s3_bucket_ownership_controls" "data" {
  bucket = aws_s3_bucket.data.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_ownership_controls" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_ownership_controls" "obs" {
  bucket = aws_s3_bucket.obs.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# 버킷 정책. 두 가지 거부 규칙을 둡니다.
data "aws_iam_policy_document" "bucket" {
  for_each = local.buckets

  # 1) HTTPS가 아닌 요청은 모든 S3 액션을 거부합니다.
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value.arn, "${each.value.arn}/*"]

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

  # 2) 객체 읽기·쓰기·삭제는 S3 게이트웨이 엔드포인트 경유만 허용합니다.
  # 버킷 관리 API(정책·수명주기 변경 등)는 막지 않습니다. Terraform과 관리자가 VPC 밖에서
  # 실행되므로, 이 규칙을 관리 API까지 넓히면 스스로 잠기게 됩니다.
  # models 버킷: 이 규칙 때문에 vLLM 가중치 업로드는 VPC 안(클러스터 Job)에서 해야 합니다.
  statement {
    sid    = "DenyObjectAccessOutsideVpce"
    effect = "Deny"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:GetObjectVersion",
      "s3:DeleteObjectVersion",
    ]
    resources = ["${each.value.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEquals"
      variable = "aws:SourceVpce"
      values   = [aws_vpc_endpoint.s3.id]
    }
  }
}

# 버킷 정책도 버킷별로 씁니다(위 공개 차단과 같은 이유).
# 퍼블릭 차단 설정과 동시에 적용하면 충돌할 수 있어 차단 리소스 뒤에 둡니다.
resource "aws_s3_bucket_policy" "data" {
  bucket     = aws_s3_bucket.data.id
  policy     = data.aws_iam_policy_document.bucket["data"].json
  depends_on = [aws_s3_bucket_public_access_block.data]
}

resource "aws_s3_bucket_policy" "models" {
  bucket     = aws_s3_bucket.models.id
  policy     = data.aws_iam_policy_document.bucket["models"].json
  depends_on = [aws_s3_bucket_public_access_block.models]
}

resource "aws_s3_bucket_policy" "obs" {
  bucket     = aws_s3_bucket.obs.id
  policy     = data.aws_iam_policy_document.bucket["obs"].json
  depends_on = [aws_s3_bucket_public_access_block.obs]
}

# ---- data: 업로드 PDF 원본, 보고서, 검증 영상 ----

resource "aws_s3_bucket_versioning" "data" {
  bucket = aws_s3_bucket.data.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "data" {
  bucket = aws_s3_bucket.data.id

  rule {
    # Bucket Key를 켜서 KMS 요청 요금을 줄입니다.
    bucket_key_enabled = true

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.service.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data" {
  bucket = aws_s3_bucket.data.id

  # 버전 관리를 켠 뒤 수명주기를 설정해야 하므로 순서를 명시합니다.
  depends_on = [aws_s3_bucket_versioning.data]

  # 검증 영상은 좌표 추출 후 원본을 버립니다. 1일 뒤 현재 버전을 지우고,
  # 이전 버전도 1일 뒤 지워 지운 영상이 남지 않게 합니다.
  rule {
    id     = "expire-tmp-video"
    status = "Enabled"

    filter {
      prefix = "tmp/video/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  # 업로드 PDF 원본의 이전 버전은 1일만 보관합니다(확인 완료 후 원본 삭제와 맞춤, 3.10).
  # PDF 원본·추출 텍스트(documents/{id}/…). 보존 기간 삭제(#482) 뒤 이전 버전이 30일 남지 않게 1일. 접두사는 변수 pdf_original_prefix
  rule {
    id     = "pdf-original-noncurrent-1d"
    status = "Enabled"

    filter {
      prefix = var.pdf_original_prefix
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  # 그 밖의 이전 버전은 30일 보관합니다.
  rule {
    id     = "noncurrent-30d"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  rule {
    id     = "abort-multipart-7d"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# ---- models: vLLM 모델 가중치 (SSE-S3) ----

# SSE-S3(AES256)를 씁니다(3.10 확정). 가중치는 민감 개인정보가 아니고, CMK는 키 요금과 KMS 요청 요금이 듭니다.
# trivy:ignore:AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    id     = "abort-multipart-7d"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# ---- obs: Loki 로그, Tempo 트레이스 (SSE-S3, 14일 뒤 삭제) ----

# SSE-S3(AES256)를 씁니다(3.10 확정). 관측 데이터는 개인정보가 아니고, CMK는 키 요금과 KMS 요청 요금이 듭니다.
# trivy:ignore:AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "obs" {
  bucket = aws_s3_bucket.obs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "obs" {
  bucket = aws_s3_bucket.obs.id

  rule {
    id     = "expire-14d"
    status = "Enabled"

    filter {}

    expiration {
      days = 14
    }
  }

  rule {
    id     = "abort-multipart-7d"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}
