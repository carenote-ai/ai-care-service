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
    condition     = length(aws_iam_role.pod) == 14
    error_message = "3.17 표의 Pod 역할 13개 + mlflow(EBS CSI 별도)가 있어야 합니다."
  }

  # GitHub OIDC 역할은 우리 저장소 main 브랜치만
  assert {
    condition = contains(
      flatten([for c in data.aws_iam_policy_document.github_main_trust.statement[0].condition : tolist(c.values) if c.variable == "token.actions.githubusercontent.com:sub"]),
      "repo:carenote-ai@361426681/ai-care-service@1472749715:ref:refs/heads/main",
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

run "github_terraform_ephemeral" {
  command = plan

  # 액션에 서비스 전체 와일드카드(<서비스>:*)가 없어야 함
  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.github_terraform_ephemeral.statement : [
        for a in s.actions : !endswith(a, ":*")
      ]
    ]))
    error_message = "GitHub Terraform 역할에 <서비스>:* 액션이 있으면 안 됩니다."
  }

  # 정책 붙이기·떼기는 AWS 관리형 EKS 정책 4개로만 제한
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_terraform_ephemeral.statement :
      !anytrue([for a in s.actions : contains(["iam:AttachRolePolicy", "iam:DetachRolePolicy"], a)]) ||
      anytrue([for c in s.condition : c.variable == "iam:PolicyARN" && length(c.values) == 4])
    ])
    error_message = "AttachRolePolicy·DetachRolePolicy에는 iam:PolicyARN 조건(정책 4개)이 있어야 합니다."
  }

  # PassRole 은 넘길 서비스를 반드시 지정
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_terraform_ephemeral.statement :
      !contains(s.actions, "iam:PassRole") || anytrue([for c in s.condition : c.variable == "iam:PassedToService"])
    ])
    error_message = "iam:PassRole에는 iam:PassedToService 조건이 있어야 합니다."
  }

  # IAM 쓰기 권한은 일회용 역할 이름 패턴에만
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_terraform_ephemeral.statement :
      !anytrue([for a in s.actions : contains(["iam:CreateRole", "iam:DeleteRole", "iam:AttachRolePolicy"], a)]) ||
      alltrue([for r in s.resources : can(regex(":role/(ai-care-cluster|app-eks-node-group|gpu-eks-node-group|media-eks-node-group)-\\*$", r))])
    ])
    error_message = "IAM 역할 생성·삭제·정책 붙이기는 일회용 역할 이름 패턴에만 허용합니다."
  }

  # ENI 삭제는 ai-care 클러스터 태그가 붙은 것만(teardown.sh 5-1)
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_terraform_ephemeral.statement :
      !contains(s.actions, "ec2:DeleteNetworkInterface") || anytrue([
        for c in s.condition : c.variable == "aws:ResourceTag/cluster.k8s.amazonaws.com/name" && contains(c.values, "ai-care") && length(c.values) == 1
      ])
    ])
    error_message = "ec2:DeleteNetworkInterface에는 ai-care 클러스터 태그 조건이 있어야 합니다."
  }
}

run "github_ecr_push" {
  command = plan

  # 리소스 ARN을 plan 때 알 수 있게 고정(조건 계산용)
  override_resource {
    target          = aws_ecr_repository.this
    override_during = plan
    values          = { arn = "arn:aws:ecr:ap-northeast-2:123456789012:repository/ai-care/x" }
  }
  override_resource {
    target          = aws_secretsmanager_secret.this
    override_during = plan
    values          = { arn = "arn:aws:secretsmanager:ap-northeast-2:123456789012:secret:ai-care/x" }
  }
  override_resource {
    target          = aws_kms_key.service
    override_during = plan
    values          = { arn = "arn:aws:kms:ap-northeast-2:123456789012:key/x" }
  }

  # 리소스 * 는 로그인 토큰 발급(리소스 단위 권한 미지원)에만
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_ecr_push.statement :
      !contains(s.resources, "*") || s.actions == toset(["ecr:GetAuthorizationToken"])
    ])
    error_message = "ECR 푸시 역할에서 리소스 * 는 ecr:GetAuthorizationToken 에만 허용합니다."
  }

  # 시크릿 읽기는 1개(Discord 운영 채널 웹훅)만
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_ecr_push.statement :
      !contains(s.actions, "secretsmanager:GetSecretValue") || length(s.resources) == 1
    ])
    error_message = "ECR 푸시 역할의 GetSecretValue 는 시크릿 1개에만 허용합니다."
  }

  # 복호화는 Secrets Manager 경유만
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.github_ecr_push.statement :
      !contains(s.actions, "kms:Decrypt") || anytrue([for c in s.condition : c.variable == "kms:ViaService"])
    ])
    error_message = "ECR 푸시 역할의 kms:Decrypt 에는 kms:ViaService 조건이 있어야 합니다."
  }
}

run "field_encrypt_purposes" {
  command = plan

  override_resource {
    target          = aws_kms_key.service
    override_during = plan
    values          = { arn = "arn:aws:kms:ap-northeast-2:123456789012:key/x" }
  }

  # 역할별 kms:Encrypt 허용 용도 = 코드 PURPOSE_POLICY (api 전부, 긴급 워커·DLQ 처리기는 emergency_call 만)
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.api.statement : [
        for c in s.condition : tolist(c.values) if c.variable == "kms:EncryptionContext:purpose"
      ] if contains(s.actions, "kms:Encrypt")
    ])) == toset(["address", "phone", "contact", "health", "email", "emergency_call"])
    error_message = "API의 kms:Encrypt 허용 용도는 FIELD_PURPOSES 6개여야 합니다."
  }
  assert {
    condition = alltrue([
      for d in [data.aws_iam_policy_document.worker_emergency, data.aws_iam_policy_document.dlq_handler] :
      toset(flatten([
        for s in d.statement : [
          for c in s.condition : tolist(c.values) if c.variable == "kms:EncryptionContext:purpose"
        ] if contains(s.actions, "kms:Encrypt")
      ])) == toset(["emergency_call"])
    ])
    error_message = "긴급 워커·DLQ 처리기의 kms:Encrypt 허용 용도는 emergency_call 하나여야 합니다."
  }

  # 정기 워커는 보존 기간 삭제의 전화번호 덮어쓰기만 암호화(#482)
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.worker_regular.statement : [
        for c in s.condition : tolist(c.values) if c.variable == "kms:EncryptionContext:purpose"
      ] if contains(s.actions, "kms:Encrypt")
    ])) == toset(["phone"])
    error_message = "정기 워커의 kms:Encrypt 허용 용도는 phone 하나여야 합니다."
  }

  # 조건 없는 kms:Encrypt 금지(모든 Pod 역할)
  assert {
    condition = alltrue(flatten([
      for d in [data.aws_iam_policy_document.api, data.aws_iam_policy_document.worker_emergency, data.aws_iam_policy_document.worker_regular, data.aws_iam_policy_document.dlq_handler] : [
        for s in d.statement :
        !contains(s.actions, "kms:Encrypt") || anytrue([for c in s.condition : c.variable == "kms:EncryptionContext:purpose" && c.test == "StringEquals"])
      ]
    ]))
    error_message = "kms:Encrypt 에는 kms:EncryptionContext:purpose StringEquals 조건이 있어야 합니다."
  }
}

run "vllm_models_no_delete" {
  command = plan

  # vLLM 은 가중치를 받고, 없으면 올리기만. 지우기 권한은 주지 않음(SPEC-llm B단계)
  assert {
    condition     = toset(flatten([for s in data.aws_iam_policy_document.vllm.statement : s.actions])) == toset(["s3:ListBucket", "s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"])
    error_message = "vllm 역할은 models 버킷 ListBucket·GetObject·PutObject·AbortMultipartUpload만 가져야 합니다."
  }
}

run "force_mfa" {
  command = plan

  # 이름(ForceMFA)대로 MFA 없는 세션을 막는 Deny 가 있어야 함(12/18 발견: 허용 문만 있었음)
  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.force_mfa.statement :
      st.effect == "Deny" && contains(st.not_actions, "sts:GetSessionToken") &&
      anytrue([for c in st.condition : c.test == "BoolIfExists" && c.variable == "aws:MultiFactorAuthPresent" && contains(c.values, "false")])
    ])
    error_message = "ForceMFA 에 MFA 없는 세션을 막는 Deny 문이 있어야 합니다."
  }
}
