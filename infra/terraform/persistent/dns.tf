# 호스팅 영역과 와일드카드 인증서 (인프라 3.4).
# 도메인은 변수 domain_name으로 받습니다(구입 전이라 기본값 없음).
resource "aws_route53_zone" "main" {
  name = var.domain_name
  # 콘솔에서 만들 때 적은 설명. 비워 두면 가져올 때 "Managed by Terraform"으로 덮어씁니다.
  comment = "돌봄 노트"
}

# 영역은 12/1 콘솔에서 먼저 만들고 구입처 네임서버를 이 영역 NS로 바꿨습니다.
# 새로 만들면 NS가 달라져 위임이 끊기므로, 첫 apply에서 기존 영역을 가져옵니다.
import {
  to = aws_route53_zone.main
  id = "Z0921565S07Z8CSW73RL"
}

# 루트 도메인과 *.루트 도메인을 한 인증서로 씁니다. 검증은 DNS 방식입니다.
resource "aws_acm_certificate" "wildcard" {
  domain_name               = var.domain_name
  subject_alternative_names = ["*.${var.domain_name}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# 검증용 CNAME 레코드. 루트와 *.루트는 ACM이 같은 CNAME 하나로 검증하므로 레코드도 하나만 둡니다.
# (레코드 이름을 for_each 키로 쓰면 apply 전에는 몰라서 plan이 실패하고,
#  두 리소스가 같은 레코드를 관리하면 한쪽을 지울 때 레코드가 사라집니다.)
locals {
  acm_dvo = tolist(aws_acm_certificate.wildcard.domain_validation_options)[0]
}

resource "aws_route53_record" "acm_validation" {
  zone_id         = aws_route53_zone.main.zone_id
  name            = local.acm_dvo.resource_record_name
  type            = local.acm_dvo.resource_record_type
  records         = [local.acm_dvo.resource_record_value]
  ttl             = 60
  allow_overwrite = true
}

# aws_acm_certificate_validation은 만들지 않습니다.
# 도메인을 구입해 NS를 위임하기 전에는 apply가 검증 완료를 기다리며 멈추기 때문입니다.
# 위임 후에 추가합니다.
