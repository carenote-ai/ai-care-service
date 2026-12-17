# APK 배포 주소 (풀스택 12/6 요청 결정 4, 명세 부록 B 175번).
# care-app의 "업데이트" 버튼(CM-091)이 여는 고정 주소입니다: https://<도메인>/download/care-app/latest.apk
# 저장소가 비공개라 GitHub Release는 로그인한 팀원만 받을 수 있어 공개 주소를 따로 둡니다.
# 흐름: ALB → FE nginx /download/ → S3 게이트웨이 엔드포인트 → 이 버킷. CloudFront·별도 인증서는 쓰지 않습니다.
# 클러스터가 꺼져 있으면 받을 수 없지만 문제없습니다. 업데이트 버튼은 서버가 403(CLIENT_VERSION_UNSUPPORTED)으로
# 응답했을 때만 뜨므로, 버튼이 보일 때는 서버(FE 포함)가 이미 켜져 있습니다.
# 올리기: main 브랜치의 APK 워크플로가 역할 ai-care-github-apk-upload로 아래 두 파일을 올립니다.
#   care-app/<버전>.apk, care-app/latest.apk  (detect-app/도 같은 방식)
#   --content-type application/vnd.android.package-archive
# 섀도 낙상 모델(#634): models/fall-shadow/<sha256>.onnx 에 둡니다. 공개 경로가 아니고, 감지 기기가 API에서 받은
#   5분짜리 presigned URL로 내려받습니다. 지금은 인프라가 손으로 올립니다.

# 액세스 로그 버킷은 만들지 않습니다(s3.tf와 같은 이유). APK는 공개 파일이라 버전 관리 대신 파일 이름에 버전을 넣습니다.
# trivy:ignore:AWS-0089
# trivy:ignore:AWS-0090
resource "aws_s3_bucket" "apk" {
  bucket = "ai-care-apk-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "apk" {
  bucket = aws_s3_bucket.apk.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "apk" {
  bucket = aws_s3_bucket.apk.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# 공개 배포 파일이라 SSE-S3로 충분합니다. KMS 키를 쓰면 익명 읽기(엔드포인트 경유)가 키 권한 없이 실패합니다.
# trivy:ignore:AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "apk" {
  bucket = aws_s3_bucket.apk.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

data "aws_iam_policy_document" "apk_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.apk.arn, "${aws_s3_bucket.apk.arn}/*"]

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

  # 읽기는 VPC 안(FE nginx)에서 S3 게이트웨이 엔드포인트를 거친 요청만 허용합니다(기존 버킷과 같은 방식).
  # aws:SourceVpce 조건이 있으면 AWS는 이 정책을 공개 정책으로 보지 않아 퍼블릭 차단과 충돌하지 않습니다.
  # APK 두 경로만 엽니다. models/ 는 비공개라 API 역할이 서명한 presigned URL로만 받습니다(#634).
  statement {
    sid       = "AllowReadViaVpce"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.apk.arn}/care-app/*", "${aws_s3_bucket.apk.arn}/detect-app/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceVpce"
      values   = [aws_vpc_endpoint.s3.id]
    }
  }
}

resource "aws_s3_bucket_policy" "apk" {
  bucket     = aws_s3_bucket.apk.id
  policy     = data.aws_iam_policy_document.apk_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.apk]
}

# ---- CI 업로드 역할 (main 브랜치만) ----

resource "aws_iam_role" "github_apk_upload" {
  name               = "ai-care-github-apk-upload"
  assume_role_policy = data.aws_iam_policy_document.github_main_trust.json
}

data "aws_iam_policy_document" "github_apk_upload" {
  statement {
    sid = "PutApk"
    # GetObject는 같은 versionCode의 APK가 이미 있는지 head-object로 확인하는 데 씁니다(#216 ①).
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.apk.arn}/*.apk"]
  }
}

resource "aws_iam_role_policy" "github_apk_upload" {
  name   = "ai-care-github-apk-upload"
  role   = aws_iam_role.github_apk_upload.id
  policy = data.aws_iam_policy_document.github_apk_upload.json
}
