# Prometheus용 EBS 볼륨 (인프라 3.2, 3.15). 앱 노드와 같은 가용 영역에 고정합니다.
# 실수로 지우면 메트릭 이력이 사라지므로 prevent_destroy를 겁니다.
resource "aws_ebs_volume" "prometheus" {
  availability_zone = var.app_az
  size              = 20
  type              = "gp3"
  encrypted         = true
  kms_key_id        = aws_kms_key.service.arn

  tags = {
    Name = "ai-care-prometheus"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# LiveKit media 노드용 고정 IP (인프라 3.20).
resource "aws_eip" "media" {
  domain = "vpc"

  tags = {
    Name = "ai-care-media"
  }
}
