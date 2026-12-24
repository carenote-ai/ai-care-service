# 긴급 워커 부하 시험에만 쓰는 임시 AWS 리소스(../README.md). 시험이 끝나면 destroy 로 모두 지웁니다.
# 운영 묶음(persistent·ephemeral)과 state 를 나눠, 이 묶음을 지워도 운영 리소스는 바뀌지 않습니다.
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }
  # bucket 은 `terraform init -backend-config="bucket=<state 버킷 이름>"` 으로 넘깁니다(persistent 와 같음)
  backend "s3" {
    key          = "loadtest/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = "ap-northeast-2"
  default_tags {
    tags = {
      project = "ai-care"
      bundle  = "loadtest"
      budget  = "infra"
    }
  }
}

data "aws_caller_identity" "current" {}

# 가시성·재시도 횟수·암호화는 운영 긴급 큐(persistent/sqs.tf)와 같은 값
resource "aws_sqs_queue" "emergency" {
  name                       = "ai-care-loadtest-emergency"
  visibility_timeout_seconds = 30
  message_retention_seconds  = 86400
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.emergency_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "emergency_dlq" {
  name                       = "ai-care-loadtest-emergency-dlq"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 86400
  sqs_managed_sse_enabled    = true
}

# 시험용 워커와 부하 도구의 역할. 시험용 큐 2개만 쓸 수 있고 운영 큐·KMS·비밀은 못 씁니다.
resource "aws_iam_role" "loadtest" {
  name = "ai-care-loadtest"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Principal = { Service = "pods.eks.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "loadtest" {
  name = "loadtest-queues"
  role = aws_iam_role.loadtest.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:SendMessage"]
      Resource = [aws_sqs_queue.emergency.arn, aws_sqs_queue.emergency_dlq.arn]
    }]
  })
}

resource "aws_eks_pod_identity_association" "loadtest" {
  cluster_name    = "ai-care"
  namespace       = "loadtest"
  service_account = "loadtest"
  role_arn        = aws_iam_role.loadtest.arn
}

output "queue_url" {
  value = aws_sqs_queue.emergency.url
}

output "dlq_url" {
  value = aws_sqs_queue.emergency_dlq.url
}
