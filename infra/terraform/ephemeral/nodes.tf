# media 노드 전용 보안 그룹. LiveKit이 LTE 폰의 직접 영상 접속을 받습니다(인프라 3.20.3).
# 7880(LiveKit API)은 열지 않습니다.
resource "aws_security_group" "media" {
  name        = "ai-care-media"
  description = "LiveKit media node ingress"
  vpc_id      = local.p.vpc_id

  tags = {
    Name = "ai-care-media"
  }
}

locals {
  media_ingress = {
    rtc-tcp  = { port = 7881, protocol = "tcp", description = "LiveKit RTC over TCP" }
    rtc-udp  = { port = 7882, protocol = "udp", description = "LiveKit RTC over UDP" }
    turn-tls = { port = 443, protocol = "tcp", description = "LiveKit TURN over TLS" }
    turn-udp = { port = 3478, protocol = "udp", description = "LiveKit TURN over UDP" }
  }
}

# 0.0.0.0/0 인바운드: LTE 폰이 영상 서버에 직접 접속하므로 출발지 IP를 제한할 수 없습니다(인프라 3.20.3, 보안팀 검토 대상).
resource "aws_vpc_security_group_ingress_rule" "media" {
  for_each = local.media_ingress

  security_group_id = aws_security_group.media.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = each.value.protocol
  from_port         = each.value.port
  to_port           = each.value.port
  description       = each.value.description
}

# 노드가 클러스터에 합류하고 이미지를 받으려면 전체 아웃바운드가 필요합니다.
# trivy:ignore:AWS-0104
resource "aws_vpc_security_group_egress_rule" "media_all" {
  security_group_id = aws_security_group.media.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  description       = "Allow all outbound"
}

locals {
  # 세 그룹 공통: 온디맨드, IMDSv2 필수, hop limit 1 (인프라 3.17).
  node_common = {
    capacity_type = "ON_DEMAND"
    metadata_options = {
      http_endpoint               = "enabled"
      http_tokens                 = "required"
      http_put_response_hop_limit = 1
    }
  }

  node_groups = {
    app = merge(local.node_common, {
      instance_types = ["t3.large"]
      ami_type       = "AL2023_x86_64_STANDARD"
      # 12/22 3→4: 2a·2c에 2대씩. AZ 하나가 통째로 빠져도 남은 2대에 requests 합이 들어가야 합니다(인프라 3.2).
      # Auto Scaling이 서브넷(AZ)마다 같은 대수로 나눕니다.
      min_size     = 4
      desired_size = 4
      max_size     = 4
      subnet_ids   = local.p.private_subnet_ids
      labels       = { workload = "app" }
    })

    gpu = merge(local.node_common, {
      instance_types = ["g5.xlarge"]
      ami_type       = "AL2023_x86_64_NVIDIA"
      min_size       = 0
      desired_size   = 0
      max_size       = 1
      # AZ에 묶인 데이터가 없어 두 AZ 중 용량이 있는 쪽에서 뜨게 합니다(인프라 3.6).
      subnet_ids = local.p.private_subnet_ids
      labels     = { workload = "gpu" }
      # AMI 기본 루트 20GB로는 vLLM 이미지(압축 10GB)와 Qwen3.5 9B 가중치(19GB)가 들어가지 않습니다(SPEC-llm B단계).
      block_device_mappings = {
        xvda = {
          device_name = "/dev/xvda"
          ebs = {
            volume_size           = 100
            volume_type           = "gp3"
            encrypted             = true
            delete_on_termination = true
          }
        }
      }
      taints = {
        gpu = { key = "nvidia.com/gpu", value = "true", effect = "NO_SCHEDULE" }
      }
      # GPU 비용을 따로 집계합니다(인프라 6장). 모듈이 시작 템플릿의 tag_specifications로 인스턴스·볼륨·ENI에 붙입니다.
      # 공급자 default_tags(budget=infra)는 tag_specifications에 들어가지 않아 여기서 직접 줍니다.
      tags = { budget = "gpu" }
    })

    media = merge(local.node_common, {
      instance_types = ["t3.medium"]
      ami_type       = "AL2023_x86_64_STANDARD"
      # LiveKit 1대(SPEC-livekit). GPU 처럼 평소 0대, 쓸 때 infra-media-up / infra-media-down 워크플로로 켜고 끔(12/21).
      # 모듈이 desired_size 변경을 무시하므로 이 값은 매일 원복 때 처음 만드는 값입니다.
      min_size     = 0
      desired_size = 0
      max_size     = 1
      # public 서브넷에는 NAT가 없어 공인 IP가 있어야 클러스터에 합류합니다. AZ는 gpu처럼 둘 중 뜨는 쪽을 씁니다.
      subnet_ids             = local.p.public_subnet_ids
      vpc_security_group_ids = [aws_security_group.media.id]
      network_interfaces = [{
        device_index                = 0
        associate_public_ip_address = true
      }]
      labels = { workload = "media" }
      taints = {
        media = { key = "dedicated", value = "media", effect = "NO_SCHEDULE" }
      }
    })
  }
}
