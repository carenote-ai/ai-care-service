terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }

  # 처음에는 로컬 state로 버킷을 만들었고(12/2), 지금은 그 버킷에 state를 둡니다.
  # bucket은 계정 ID가 들어가므로 코드에 적지 않고
  # `terraform init -backend-config="bucket=<state 버킷 이름>"`으로 넘깁니다(README.md 참고).
  backend "s3" {
    key          = "bootstrap/terraform.tfstate"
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
      bundle  = "bootstrap"
    }
  }
}
