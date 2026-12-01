terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }

  # 처음에는 로컬 state로 버킷을 만듭니다. 버킷이 생긴 뒤 아래 블록의 주석을 풀고
  # `terraform init -migrate-state -backend-config="bucket=<state 버킷 이름>"`으로 옮깁니다.
  # (절차는 README.md 참고. 버킷 이름은 계정 ID가 들어가므로 코드에 적지 않습니다.)
  #
  # backend "s3" {
  #   key          = "bootstrap/terraform.tfstate"
  #   region       = "ap-northeast-2"
  #   use_lockfile = true
  #   encrypt      = true
  # }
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
