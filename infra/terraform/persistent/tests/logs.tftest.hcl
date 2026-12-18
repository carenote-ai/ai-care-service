# 보안 로그(#900 F7) 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }
}

variables {
  domain_name = "example.com"
}

run "security_logs" {
  command = plan

  # 제어부 로그 그룹은 EKS 가 쓰는 이름 그대로, 밤에 지워지지 않는 이 묶음에 있어야 함
  assert {
    condition     = aws_cloudwatch_log_group.eks_cluster.name == "/aws/eks/ai-care/cluster" && aws_cloudwatch_log_group.eks_cluster.retention_in_days == 7
    error_message = "EKS 제어부 로그 그룹(/aws/eks/ai-care/cluster, 7일 보관)이 있어야 합니다."
  }
}
