# 저장소·비밀 보관함·KMS 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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


variables {
  domain_name = "example.com"
}

run "storage_and_secrets" {
  command = plan

  # ACM 검증 CNAME 값은 apply 전에는 알 수 없어서, 레코드 속성 확인을 위해 임의 값을 줍니다.
  # 루트와 와일드카드가 같은 CNAME을 쓰는 상황을 흉내 냅니다.
  override_resource {
    target          = aws_acm_certificate.wildcard
    override_during = plan
    values = {
      domain_validation_options = [
        {
          domain_name           = "example.com"
          resource_record_name  = "_acme.example.com."
          resource_record_type  = "CNAME"
          resource_record_value = "_acme.acm-validations.aws."
        },
        {
          domain_name           = "*.example.com"
          resource_record_name  = "_acme.example.com."
          resource_record_type  = "CNAME"
          resource_record_value = "_acme.acm-validations.aws."
        },
      ]
    }
  }

  # 비밀 보관함: 9개, 모든 이름이 ai-care/ 로 시작
  assert {
    condition     = length(aws_secretsmanager_secret.this) == 9
    error_message = "비밀 보관함은 9개여야 합니다."
  }

  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.this : startswith(s.name, "ai-care/")])
    error_message = "모든 비밀 보관함 이름은 ai-care/ 로 시작해야 합니다."
  }

  # KMS 키 회전
  assert {
    condition     = aws_kms_key.service.enable_key_rotation == true
    error_message = "서비스 KMS 키는 자동 회전이 켜져 있어야 합니다."
  }

  # EBS: 20GB gp3, 암호화, 앱 노드와 같은 AZ
  assert {
    condition     = aws_ebs_volume.prometheus.size == 20 && aws_ebs_volume.prometheus.type == "gp3"
    error_message = "Prometheus EBS는 20GB gp3여야 합니다."
  }

  assert {
    condition     = aws_ebs_volume.prometheus.encrypted == true
    error_message = "Prometheus EBS는 암호화되어야 합니다."
  }

  assert {
    condition     = aws_ebs_volume.prometheus.availability_zone == var.app_az
    error_message = "Prometheus EBS는 app_az 가용 영역에 있어야 합니다."
  }
}
