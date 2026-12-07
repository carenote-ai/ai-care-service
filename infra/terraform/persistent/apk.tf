# APK 배포 주소 (풀스택 12/6 요청 결정 4, 명세 부록 B 175번).
# care-app의 "업데이트" 버튼(CM-091)이 여는 고정 주소입니다: https://download.<도메인>/care-app/latest.apk
# 저장소가 비공개라 GitHub Release는 로그인한 팀원만 받을 수 있어, S3 + CloudFront로 공개 주소를 둡니다.
# 버킷 자체는 비공개이고 CloudFront(OAC)만 읽습니다. 클러스터를 끈 시간에도 받을 수 있습니다.
# 올리기: main 브랜치의 APK 워크플로가 역할 ai-care-github-apk-upload로 아래 두 파일을 올립니다.
#   care-app/<버전>.apk, care-app/latest.apk  (detect-app/도 같은 방식)
#   --content-type application/vnd.android.package-archive

locals {
  apk_domain = "download.${var.domain_name}"
}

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

# 공개 배포 파일이라 SSE-S3로 충분합니다. KMS 키를 쓰면 CloudFront에 키 권한까지 줘야 합니다.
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

  # 이 배포(distribution)만 읽을 수 있습니다.
  statement {
    sid       = "AllowCloudFrontRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.apk.arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.apk.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "apk" {
  bucket     = aws_s3_bucket.apk.id
  policy     = data.aws_iam_policy_document.apk_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.apk]
}

# ---- 인증서 (us-east-1) ----

resource "aws_acm_certificate" "apk" {
  provider          = aws.us_east_1
  domain_name       = local.apk_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

locals {
  apk_dvo = tolist(aws_acm_certificate.apk.domain_validation_options)[0]
}

resource "aws_route53_record" "apk_validation" {
  zone_id         = aws_route53_zone.main.zone_id
  name            = local.apk_dvo.resource_record_name
  type            = local.apk_dvo.resource_record_type
  records         = [local.apk_dvo.resource_record_value]
  ttl             = 60
  allow_overwrite = true
}

# CloudFront는 발급 완료된 인증서만 받으므로 검증을 기다립니다. NS 위임은 끝났습니다(와일드카드 인증서 ISSUED).
resource "aws_acm_certificate_validation" "apk" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.apk.arn
  validation_record_fqdns = [aws_route53_record.apk_validation.fqdn]
}

# ---- CloudFront ----

resource "aws_cloudfront_origin_access_control" "apk" {
  name                              = "ai-care-apk"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# latest.apk가 바뀌면 바로 보여야 하므로 캐시하지 않습니다(AWS 관리형 CachingDisabled). 내려받는 횟수가 적어 비용 차이는 없습니다.
data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

# WAF·접근 로그는 쓰지 않습니다. 공개 파일 몇 개만 읽기 전용으로 내보냅니다.
# trivy:ignore:AWS-0010
# trivy:ignore:AWS-0011
resource "aws_cloudfront_distribution" "apk" {
  enabled         = true
  comment         = "ai-care APK 배포"
  aliases         = [local.apk_domain]
  price_class     = "PriceClass_200" # 한국 엣지 포함
  is_ipv6_enabled = false

  origin {
    origin_id                = "apk"
    domain_name              = aws_s3_bucket.apk.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.apk.id
  }

  default_cache_behavior {
    target_origin_id       = "apk"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.disabled.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.apk.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "apk" {
  zone_id = aws_route53_zone.main.zone_id
  name    = local.apk_domain
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.apk.domain_name
    zone_id                = aws_cloudfront_distribution.apk.hosted_zone_id
    evaluate_target_health = false
  }
}

# ---- CI 업로드 역할 (main 브랜치만) ----

resource "aws_iam_role" "github_apk_upload" {
  name               = "ai-care-github-apk-upload"
  assume_role_policy = data.aws_iam_policy_document.github_main_trust.json
}

data "aws_iam_policy_document" "github_apk_upload" {
  statement {
    sid       = "PutApk"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.apk.arn}/*.apk"]
  }
}

resource "aws_iam_role_policy" "github_apk_upload" {
  name   = "ai-care-github-apk-upload"
  role   = aws_iam_role.github_apk_upload.id
  policy = data.aws_iam_policy_document.github_apk_upload.json
}
