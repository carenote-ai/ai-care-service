# Redis 대체: ElastiCache Valkey 복제 그룹(primary 1 + replica 1, 자동 장애 조치). 인프라 3.9·3.18 (12/15 변경).
# 클러스터 안 Redis Pod 1개가 멈추면 낙상 재확인 판정이 멈춰 119 접수가 늦어져서, 단일 지점 중단을 없애려고 바꿉니다.
# 일회용 묶음에 두어 클러스터와 함께 매일 만들고 지웁니다. 판정 자료는 TTL 10분짜리라 지워져도 잃을 것이 없습니다.

locals {
  redis_name = "${var.cluster_name}-redis"
  # primary는 app AZ(노드와 같은 AZ), replica는 다른 AZ
  redis_azs = concat([local.p.app_az], [for az in local.p.azs : az if az != local.p.app_az])
}

# 비밀번호는 기존 보관함(ai-care/redis/password, hex)을 그대로 씁니다.
# ephemeral 리소스 + write-only 인자(auth_token_wo)라 값이 plan·state에 남지 않습니다.
ephemeral "aws_secretsmanager_secret_version" "redis" {
  secret_id = "ai-care/redis/password"
}

resource "aws_elasticache_subnet_group" "redis" {
  name       = local.redis_name
  subnet_ids = local.p.private_subnet_ids
}

# 보안 그룹·규칙 설명은 EC2가 ASCII만 받으므로 영어로 씁니다.
resource "aws_security_group" "redis" {
  name        = local.redis_name
  description = "ElastiCache Valkey: 6379 from EKS nodes only"
  vpc_id      = local.p.vpc_id
}

# Pod는 VPC CNI로 노드 ENI의 보조 IP를 쓰므로 노드 보안 그룹에서 오는 연결만 받으면 됩니다.
resource "aws_vpc_security_group_ingress_rule" "redis_from_nodes" {
  security_group_id            = aws_security_group.redis.id
  description                  = "Valkey from EKS nodes"
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = module.eks.node_security_group_id
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id = local.redis_name
  description          = "ai-care realtime pub/sub and fall judgment state"

  engine         = "valkey"
  engine_version = "8.0"
  node_type      = "cache.t4g.micro"
  port           = 6379

  num_cache_clusters          = 2
  preferred_cache_cluster_azs = local.redis_azs
  automatic_failover_enabled  = true
  multi_az_enabled            = true

  subnet_group_name  = aws_elasticache_subnet_group.redis.name
  security_group_ids = [aws_security_group.redis.id]

  # AUTH 를 쓰려면 전송 중 암호화가 필요합니다. 앱은 rediss:// 로 붙습니다.
  transit_encryption_enabled = true
  at_rest_encryption_enabled = true
  auth_token_wo              = ephemeral.aws_secretsmanager_secret_version.redis.secret_string
  auth_token_wo_version      = 1

  # 매일 지우므로 백업·최종 스냅샷을 두지 않습니다.
  snapshot_retention_limit = 0
  apply_immediately        = true
}
