# IAM 신뢰 정책 시험. mock provider로 plan만 돌립니다.

mock_provider "aws" {
  # 정책 JSON은 mock이 임의 문자열을 만들어 IAM 검증에 걸리므로 빈 객체로 고정합니다.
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
  override_during = plan
}

override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = "123456789012"
  }
}

variables {
  domain_name = "example.com"
}

run "trust_policies" {
  command = plan

  # Pod Identity 역할은 EKS Pod Identity 서비스만 믿습니다
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.pod_trust.statement :
      alltrue([for p in s.principals : p.type == "Service" && contains(tolist(p.identifiers), "pods.eks.amazonaws.com") && length(p.identifiers) == 1])
    ])
    error_message = "Pod Identity 역할의 신뢰 대상은 pods.eks.amazonaws.com 하나여야 합니다."
  }

  assert {
    condition     = length(aws_iam_role.pod) == 13
    error_message = "3.17 표의 Pod 역할 13개(EBS CSI 별도)가 있어야 합니다."
  }

  # GitHub OIDC 역할은 우리 저장소 main 브랜치만
  assert {
    condition = contains(
      flatten([for c in data.aws_iam_policy_document.github_main_trust.statement[0].condition : tolist(c.values) if c.variable == "token.actions.githubusercontent.com:sub"]),
      "repo:carenote-ai/ai-care-service:ref:refs/heads/main",
    )
    error_message = "GitHub 역할의 sub 조건은 main 브랜치여야 합니다."
  }

  assert {
    condition = alltrue([
      for c in data.aws_iam_policy_document.github_main_trust.statement[0].condition :
      c.test == "StringEquals"
    ])
    error_message = "GitHub 신뢰 조건은 와일드카드 없는 StringEquals여야 합니다."
  }
}

run "ebs_csi_kms" {
  command = plan

  # CreateGrant는 AWS 리소스(EBS)용 위임으로만 제한합니다
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.ebs_csi_kms.statement :
      !contains(s.actions, "kms:CreateGrant") || anytrue([for c in s.condition : c.variable == "kms:GrantIsForAWSResource" && contains(c.values, "true")])
    ])
    error_message = "EBS CSI의 kms:CreateGrant에는 kms:GrantIsForAWSResource=true 조건이 있어야 합니다."
  }
}
