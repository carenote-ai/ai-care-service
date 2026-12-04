# RDS 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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

run "rds_instance" {
  command = plan

  assert {
    condition     = aws_db_instance.main.multi_az == true
    error_message = "RDS는 다중 AZ 인스턴스 배포여야 합니다."
  }

  assert {
    condition     = aws_db_instance.main.deletion_protection == true
    error_message = "RDS는 삭제 보호가 켜져 있어야 합니다."
  }

  assert {
    condition     = aws_db_instance.main.storage_encrypted == true
    error_message = "RDS 저장 암호화가 켜져 있어야 합니다."
  }

  assert {
    condition     = aws_db_instance.main.manage_master_user_password == true
    error_message = "RDS 마스터 비밀번호는 RDS가 관리해야 합니다(manage_master_user_password)."
  }

  assert {
    condition     = aws_db_instance.main.publicly_accessible == false
    error_message = "RDS는 공개 접근이 없어야 합니다."
  }
}

run "rds_ingress_only_from_app_subnet" {
  command = plan

  # 인바운드는 app_az의 private 서브넷 CIDR 하나만 허용합니다.
  assert {
    condition     = aws_vpc_security_group_ingress_rule.rds_from_app.cidr_ipv4 == module.vpc.private_subnets_cidr_blocks[index(var.azs, var.app_az)]
    error_message = "DB 인바운드 CIDR은 app_az의 private 서브넷이어야 합니다."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.rds_from_app.from_port == 5432 && aws_vpc_security_group_ingress_rule.rds_from_app.to_port == 5432
    error_message = "DB 인바운드는 5432 포트만 허용해야 합니다."
  }
}
