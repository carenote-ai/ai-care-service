# VPC 네트워크 (인프라 3.3). 2개 가용 영역에 public·private 서브넷을 둡니다.
# NAT 게이트웨이는 만들지 않습니다. NAT는 일회용 묶음(tf-ephemeral)이 만듭니다.
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "6.9.0"

  name = "ai-care"
  cidr = var.vpc_cidr
  azs  = var.azs

  # 서브넷 CIDR을 /20 단위로 나눕니다. public은 0,1번, private은 8,9번 칸을 씁니다.
  public_subnets  = [for i in range(length(var.azs)) : cidrsubnet(var.vpc_cidr, 4, i)]
  private_subnets = [for i in range(length(var.azs)) : cidrsubnet(var.vpc_cidr, 4, i + 8)]

  # NAT 게이트웨이는 일회용 묶음에서 만듭니다.
  enable_nat_gateway = false

  # EKS 로드밸런서가 서브넷을 찾을 수 있도록 태그를 붙입니다.
  public_subnet_tags = {
    "kubernetes.io/role/elb" = "1"
  }

  private_subnet_tags = {
    "kubernetes.io/role/internal-elb" = "1"
  }

  # VPC 흐름 로그(보안 #900 F7). 거부된 통신만 남겨 네트워크 정책·보안 그룹이 막은 것을 확인함
  # VPC 가 이 묶음에 있어 로그 그룹·전송 역할도 여기 둠(밤에 지워지지 않음). 7일 보관
  enable_flow_log                                 = true
  flow_log_traffic_type                           = "REJECT"
  create_flow_log_cloudwatch_log_group            = true
  create_flow_log_cloudwatch_iam_role             = true
  flow_log_cloudwatch_log_group_retention_in_days = 7
  flow_log_cloudwatch_log_group_kms_key_id        = aws_kms_key.logs.arn # logs.tf
}

# S3 게이트웨이 엔드포인트. 요금 없이 S3 트래픽을 VPC 안에서 처리합니다.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = module.vpc.vpc_id
  vpc_endpoint_type = "Gateway"
  service_name      = "com.amazonaws.${var.region}.s3"

  route_table_ids = concat(module.vpc.private_route_table_ids, module.vpc.public_route_table_ids)
}
