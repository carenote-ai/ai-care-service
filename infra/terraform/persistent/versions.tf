terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }

  # 부분 backend 설정: bucket은 여기 적지 않고
  # `terraform init -backend-config="bucket=<state 버킷 이름>"`으로 넘깁니다.
  # 계정 ID가 들어간 버킷 이름을 코드에 남기지 않기 위함입니다.
  backend "s3" {
    key          = "persistent/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      project = "ai-care"
      bundle  = "persistent"
      # 비용 집계 태그. GPU 리소스는 budget=gpu로 따로 집계합니다(인프라 6장).
      budget = "infra"
    }
  }
}

# 계정 ID·ARN을 코드에 하드코딩하지 않고 현재 자격 증명에서 읽습니다.
data "aws_caller_identity" "current" {}

# CloudFront에 붙이는 인증서는 us-east-1에만 만들 수 있어 그 리전용 공급자를 하나 더 둡니다(apk.tf).
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      project = "ai-care"
      bundle  = "persistent"
      budget  = "infra"
    }
  }
}
