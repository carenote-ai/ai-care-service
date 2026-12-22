# gitops·ci 모듈이 읽을 값입니다.
output "cluster_name" {
  value = module.eks.cluster_name
}

output "cluster_endpoint" {
  value = module.eks.cluster_endpoint
}

output "kubeconfig_command" {
  description = "로컬 kubectl 연결 명령"
  value       = "aws eks update-kubeconfig --name ${module.eks.cluster_name} --region ${var.region}"
}

output "node_security_group_id" {
  value = module.eks.node_security_group_id
}

output "media_security_group_id" {
  value = aws_security_group.media.id
}

output "nat_public_ips" {
  description = "노드가 인터넷으로 나갈 때의 AZ별 출발지 IP (외부 서비스 허용 목록용)"
  value       = { for az, eip in aws_eip.nat : az => eip.public_ip }
}
