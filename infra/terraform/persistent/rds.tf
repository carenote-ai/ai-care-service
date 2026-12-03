# RDS PostgreSQL 17 (인프라 3.7). 다중 AZ 인스턴스 배포이고, 매일 정지·시작하는 운영은 원복·삭제 워크플로가 맡습니다.
# 비밀번호는 RDS가 Secrets Manager에 직접 만들어 state에 남지 않습니다.

resource "aws_db_subnet_group" "main" {
  name       = "ai-care"
  subnet_ids = module.vpc.private_subnets
}

# DB 보안 그룹. 인바운드는 app 노드 private 서브넷 CIDR 하나에서 5432만 허용합니다.
# 아웃바운드 규칙은 두지 않습니다. RDS는 먼저 연결을 걸지 않습니다.
# 보안 그룹·규칙 설명은 EC2가 ASCII만 받으므로 영어로 씁니다.
resource "aws_security_group" "rds" {
  name        = "ai-care-rds"
  description = "RDS PostgreSQL: 5432 from app node private subnet only"
  vpc_id      = module.vpc.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_app" {
  security_group_id = aws_security_group.rds.id
  description       = "PostgreSQL from app node private subnet"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = module.vpc.private_subnets_cidr_blocks[index(var.azs, var.app_az)]
}

# rds.force_ssl = 1로 TLS 연결만 받습니다.
resource "aws_db_parameter_group" "main" {
  name   = "ai-care-pg17"
  family = "postgres17"

  # AWS가 이 파라미터의 적용 방식을 pending-reboot로 돌려줘서, 맞춰 두지 않으면 plan마다 변경이 뜹니다.
  # DB는 만들 때부터 이 값으로 시작했으므로 재부팅이 필요하지 않습니다.
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }
}

# IAM 데이터베이스 인증(trivy AWS-0176)은 끕니다. 앱은 Secrets Manager의 비밀번호로 접속하며(3.16),
# IAM 인증을 쓰면 토큰 발급 경로가 하나 더 생겨 지금 범위에서 이득이 없습니다.
# 향상된 모니터링(Enhanced Monitoring)은 기본값인 끔이며, 지표는 CloudWatch로만 봅니다(3.7).
# Performance Insights는 문서에 없는 유료 기능이라 끕니다(trivy AWS-0133).
# trivy:ignore:AWS-0176
# trivy:ignore:AWS-0133
resource "aws_db_instance" "main" {
  identifier     = "ai-care"
  engine         = "postgres"
  engine_version = "17"
  instance_class = var.db_instance_class

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true
  kms_key_id        = aws_kms_key.service.arn

  # 다중 AZ: 주 DB 장애 시 대기 DB로 자동 전환합니다(3.7).
  multi_az = true

  db_name  = "aicare"
  username = "aicare_admin"

  # 마스터 비밀번호를 RDS가 Secrets Manager에 만들고, 그 암호화에도 서비스 KMS 키를 씁니다.
  manage_master_user_password   = true
  master_user_secret_kms_key_id = aws_kms_key.service.arn

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.rds.id]
  parameter_group_name   = aws_db_parameter_group.main.name
  publicly_accessible    = false

  # 실수 삭제를 막고, 삭제할 때는 최종 스냅샷을 남깁니다.
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "ai-care-final"

  backup_retention_period    = 7
  auto_minor_version_upgrade = true
  copy_tags_to_snapshot      = true

  performance_insights_enabled = false

  lifecycle {
    prevent_destroy = true
  }
}
