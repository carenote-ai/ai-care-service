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

run "rds_ingress_only_from_private_subnets" {
  command = plan

  # app 노드가 두 AZ에 뜨므로 private 서브넷마다 규칙이 하나씩 있어야 합니다. 그 밖의 대역은 허용하지 않습니다.
  assert {
    condition = (
      toset(keys(aws_vpc_security_group_ingress_rule.rds_from_app)) == toset(var.azs) &&
      toset([for r in aws_vpc_security_group_ingress_rule.rds_from_app : r.cidr_ipv4]) == toset(module.vpc.private_subnets_cidr_blocks)
    )
    error_message = "DB 인바운드 CIDR은 AZ별 private 서브넷과 정확히 같아야 합니다."
  }

  assert {
    condition = alltrue([
      for r in aws_vpc_security_group_ingress_rule.rds_from_app : r.from_port == 5432 && r.to_port == 5432 && r.ip_protocol == "tcp"
    ])
    error_message = "DB 인바운드는 5432/tcp만 허용해야 합니다."
  }
}
