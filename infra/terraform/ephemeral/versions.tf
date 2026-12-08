terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
    # ArgoCD 설치(argocd.tf). v3부터 kubernetes 설정이 블록이 아니라 속성입니다.
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.3"
    }
    # 앱이 읽는 AWS 주소 ConfigMap(app_config.tf)
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.0"
    }
  }

  # 부분 backend 설정: bucket은 여기 적지 않고
  # `terraform init -backend-config="bucket=<state 버킷 이름>"`으로 넘깁니다.
  # 계정 ID가 들어간 버킷 이름을 코드에 남기지 않기 위함입니다.
  backend "s3" {
    key          = "ephemeral/terraform.tfstate"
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
      bundle  = "ephemeral"
      # 비용 집계 태그. 일회용 묶음도 인프라 예산으로 집계합니다.
      budget = "infra"
    }
  }
}

# 계정 ID·ARN을 코드에 하드코딩하지 않고 현재 자격 증명에서 읽습니다.
data "aws_caller_identity" "current" {}
