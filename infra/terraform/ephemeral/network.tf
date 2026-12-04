# NAT Gateway: private 서브넷의 인터넷 출구입니다(노드가 이미지를 받거나 AWS API를 부를 때 씀).
# 매일 이 묶음과 함께 삭제해 쓰는 동안만 과금됩니다(인프라 3.3).
# 영구 묶음의 private 라우트 테이블마다 0.0.0.0/0 경로를 붙입니다.

resource "aws_eip" "nat" {
  domain = "vpc"

  tags = {
    Name = "ai-care-nat"
  }
}

# NAT는 app AZ의 public 서브넷에 둡니다(EKS 노드와 같은 AZ).
resource "aws_nat_gateway" "this" {
  allocation_id = aws_eip.nat.allocation_id
  subnet_id     = local.app_public_subnet_id

  tags = {
    Name = "ai-care-nat"
  }
}

resource "aws_route" "private_nat" {
  count = length(local.p.private_route_table_ids)

  route_table_id         = local.p.private_route_table_ids[count.index]
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.this.id
}
