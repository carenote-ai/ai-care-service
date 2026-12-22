# NAT Gateway: private 서브넷의 인터넷 출구입니다(노드가 이미지를 받거나 AWS API를 부를 때 씀).
# 매일 이 묶음과 함께 삭제해 쓰는 동안만 과금됩니다(인프라 3.3).
# AZ마다 하나씩 두고 각 AZ의 private 라우트 테이블을 같은 AZ의 NAT로 보냅니다.
# 하나를 같이 쓰면 그 AZ가 멈출 때 다른 AZ의 노드도 SQS·FCM·Bedrock에 닿지 못합니다.

resource "aws_eip" "nat" {
  for_each = toset(local.p.azs)

  domain = "vpc"

  tags = {
    Name = "ai-care-nat-${each.key}"
  }
}

resource "aws_nat_gateway" "this" {
  for_each = toset(local.p.azs)

  allocation_id = aws_eip.nat[each.key].allocation_id
  subnet_id     = local.public_subnet_id_by_az[each.key]

  tags = {
    Name = "ai-care-nat-${each.key}"
  }
}

# 영구 묶음의 private 라우트 테이블은 azs와 같은 순서입니다(vpc 모듈).
resource "aws_route" "private_nat" {
  for_each = zipmap(local.p.azs, local.p.private_route_table_ids)

  route_table_id         = each.value
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.this[each.key].id
}
