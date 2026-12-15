# 일회용 묶음(tf-ephemeral)과 ArgoCD 값이 읽는 출력값

output "vpc_id" {
  value = module.vpc.vpc_id
}

output "public_subnet_ids" {
  value = module.vpc.public_subnets
}

output "private_subnet_ids" {
  value = module.vpc.private_subnets
}

output "public_route_table_ids" {
  value = module.vpc.public_route_table_ids
}

# NAT 경로를 붙일 대상 (NAT는 일회용 묶음이 만듦)
output "private_route_table_ids" {
  value = module.vpc.private_route_table_ids
}

# ElastiCache 복제 그룹이 replica 를 app AZ 밖에 두려고 읽음(ephemeral/elasticache.tf)
output "azs" {
  value = var.azs
}

output "app_az" {
  value = var.app_az
}

# app 노드 그룹이 쓸 private 서브넷 (EBS·RDS 허용 CIDR와 같은 AZ)
output "app_private_subnet_id" {
  value = module.vpc.private_subnets[index(var.azs, var.app_az)]
}

# Pod Identity 연결용: ServiceAccount 키 → 역할 ARN
output "pod_role_arns" {
  value = merge(
    { for k, r in aws_iam_role.pod : k => r.arn },
    { ebs-csi-controller = aws_iam_role.ebs_csi.arn },
  )
}

output "github_ecr_push_role_arn" {
  value = aws_iam_role.github_ecr_push.arn
}

output "github_terraform_role_arn" {
  value = aws_iam_role.github_terraform.arn
}

output "sqs_queue_urls" {
  value = {
    emergency     = aws_sqs_queue.emergency.url
    emergency_dlq = aws_sqs_queue.emergency_dlq.url
    report        = aws_sqs_queue.report.url
    report_dlq    = aws_sqs_queue.report_dlq.url
  }
}

output "s3_buckets" {
  value = {
    data   = aws_s3_bucket.data.bucket
    models = aws_s3_bucket.models.bucket
    obs    = aws_s3_bucket.obs.bucket
  }
}

output "ecr_repository_urls" {
  value = { for k, r in aws_ecr_repository.this : k => r.repository_url }
}

output "rds_endpoint" {
  value = aws_db_instance.main.address
}

output "rds_identifier" {
  value = aws_db_instance.main.identifier
}

output "rds_master_secret_arn" {
  value = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "prometheus_ebs_volume_id" {
  value = aws_ebs_volume.prometheus.id
}

output "route53_zone_id" {
  value = aws_route53_zone.main.zone_id
}

output "acm_certificate_arn" {
  value = aws_acm_certificate.wildcard.arn
}

output "service_kms_key_arn" {
  value = aws_kms_key.service.arn
}

# care-app 빌드 값 APP_DOWNLOAD_URL (GitHub Actions Variables에 넣음)
output "app_download_url" {
  value = "https://${var.domain_name}/download/care-app/latest.apk"
}

output "apk_bucket_name" {
  value = aws_s3_bucket.apk.bucket
}

output "github_apk_upload_role_arn" {
  value = aws_iam_role.github_apk_upload.arn
}
