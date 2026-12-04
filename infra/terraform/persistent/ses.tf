# SES 도메인 인증과 DNS 레코드 (인프라 3.4, 기관 보고서 메일).
# 12/2 콘솔에서 먼저 만들고 DKIM 인증까지 마친 뒤 12/4 import로 가져왔습니다.
# 다시 만들면 DKIM 토큰이 바뀌고, 새 레코드가 퍼진 뒤 SES가 인증을 다시 확인합니다.
# 샌드박스와 테스트 수신자 메일 인증은 계정 설정이라 Terraform 밖에 둡니다.
resource "aws_sesv2_email_identity" "domain" {
  email_identity = var.domain_name

  # 블록을 적어 둬야 DKIM 토큰(tokens)을 아래 레코드에서 항상 참조할 수 있습니다.
  # 키 길이는 콘솔에서 만든 값과 같습니다.
  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# Easy DKIM은 토큰을 항상 3개 줍니다. 토큰은 apply 전에는 모를 수 있어 for_each 대신 count를 씁니다.
resource "aws_route53_record" "ses_dkim" {
  count   = 3
  zone_id = aws_route53_zone.main.zone_id
  name    = "${aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.domain_name}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

# DMARC는 보고만 받는 p=none으로 시작합니다.
resource "aws_route53_record" "dmarc" {
  zone_id = aws_route53_zone.main.zone_id
  name    = "_dmarc.${var.domain_name}"
  type    = "TXT"
  ttl     = 300
  records = ["v=DMARC1; p=none;"]
}
