# IAM: Pod Identity 역할(인프라 3.17), GitHub OIDC 역할(3.13)
# 역할은 영구 묶음에 두고, 클러스터와의 연결(Pod Identity association)은 일회용 묶음이 매일 만듭니다.

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition

  github_sub_main = "repo:${var.github_org}@${var.github_org_id}/${var.github_repo}@${var.github_repo_id}:ref:refs/heads/main"

  # bootstrap 묶음이 만든 state 버킷 이름 규칙과 같습니다(infra/terraform/bootstrap)
  state_bucket = "ai-care-tfstate-${local.account_id}"

  # ServiceAccount 1개 = 역할 1개. 키는 역할 이름 ai-care-<키>
  pod_policies = {
    api               = data.aws_iam_policy_document.api.json
    worker-emergency  = data.aws_iam_policy_document.worker_emergency.json
    worker-regular    = data.aws_iam_policy_document.worker_regular.json
    dlq-handler       = data.aws_iam_policy_document.dlq_handler.json
    report-cronjob    = data.aws_iam_policy_document.report_cronjob.json
    keda-operator     = data.aws_iam_policy_document.keda_operator.json
    litellm           = data.aws_iam_policy_document.litellm.json
    vllm              = data.aws_iam_policy_document.vllm.json
    external-secrets  = data.aws_iam_policy_document.external_secrets.json
    observability-obs = data.aws_iam_policy_document.obs_rw.json # loki, tempo 공용
    grafana           = data.aws_iam_policy_document.grafana.json
    external-dns      = data.aws_iam_policy_document.external_dns.json
    lb-controller     = file("${path.module}/policies/aws-load-balancer-controller.json")
    mlflow            = data.aws_iam_policy_document.mlflow.json # SPEC-ml-filter 4.1
  }
}

data "aws_partition" "current" {}

data "aws_kms_alias" "state" {
  name = "alias/ai-care-tfstate"
}

# --- Pod Identity 공통 신뢰 정책: EKS Pod Identity 서비스만, 우리 계정에서만 ---
data "aws_iam_policy_document" "pod_trust" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "pod" {
  for_each           = local.pod_policies
  name               = "ai-care-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.pod_trust.json
}

resource "aws_iam_role_policy" "pod" {
  for_each = local.pod_policies
  name     = "ai-care-${each.key}"
  role     = aws_iam_role.pod[each.key].id
  policy   = each.value
}

# EBS CSI 컨트롤러는 AWS 관리형 정책을 씁니다(Prometheus 볼륨 붙이기·떼기)
resource "aws_iam_role" "ebs_csi" {
  name               = "ai-care-ebs-csi-controller"
  assume_role_policy = data.aws_iam_policy_document.pod_trust.json
}

resource "aws_iam_role_policy_attachment" "ebs_csi" {
  role       = aws_iam_role.ebs_csi.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy"
}

# Prometheus 볼륨은 서비스 키(CMK)로 암호화돼 있어, 관리형 정책만으로는 붙일 수 없습니다(12/7 모니터링 2단계).
# CreateGrant는 EC2가 볼륨에 쓰는 위임(grant)만 허용합니다(kms:GrantIsForAWSResource).
data "aws_iam_policy_document" "ebs_csi_kms" {
  statement {
    sid       = "UseServiceKeyForEbs"
    actions   = ["kms:Decrypt", "kms:GenerateDataKeyWithoutPlaintext", "kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:DescribeKey"]
    resources = [aws_kms_key.service.arn]
  }
  statement {
    sid       = "GrantForEbsAttach"
    actions   = ["kms:CreateGrant"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "Bool"
      variable = "kms:GrantIsForAWSResource"
      values   = ["true"]
    }
  }
}

resource "aws_iam_role_policy" "ebs_csi_kms" {
  name   = "ai-care-ebs-csi-kms"
  role   = aws_iam_role.ebs_csi.id
  policy = data.aws_iam_policy_document.ebs_csi_kms.json
}

# --- 권한 정책 (3.17 표) ---
locals {
  data_objects   = "${aws_s3_bucket.data.arn}/*"
  kms_data_use   = ["kms:Decrypt", "kms:GenerateDataKey"]
  sqs_consume    = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes", "sqs:GetQueueUrl"]
  sqs_send       = ["sqs:SendMessage", "sqs:GetQueueUrl"]
  bedrock_models = ["amazon.nova-lite-v1:0", "anthropic.claude-haiku-*"]

  # 주소 컬럼은 앱이 서비스 키로 암호화하며 encryption context purpose=address를 붙입니다(3.16, 12/2 안건 20번).
  # 워커·DLQ 처리기는 이 표시가 있는 요청만 복호화할 수 있습니다(119 신고에 주소를 넣기 위해).
  address_context = {
    test     = "StringEquals"
    variable = "kms:EncryptionContext:purpose"
    values   = ["address"]
  }

  # 앱이 암호화하는 용도 전체(packages/shared/src/crypto/field-cipher.ts FIELD_PURPOSES).
  # API는 모두 암호화하고, 긴급 워커·DLQ 처리기는 119 접수 기록(emergency_call)만 암호화합니다(PURPOSE_POLICY).
  field_purposes = ["address", "phone", "contact", "health", "email", "emergency_call"]
}

data "aws_iam_policy_document" "api" {
  statement {
    sid       = "DataBucketList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.data.arn]
  }
  statement {
    sid       = "DataObjectsRW"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [local.data_objects]
  }
  statement {
    sid       = "DataKms"
    actions   = local.kms_data_use
    resources = [aws_kms_key.service.arn]
  }
  statement {
    sid       = "OutboxSend"
    actions   = local.sqs_send
    resources = [aws_sqs_queue.emergency.arn, aws_sqs_queue.report.arn]
  }
  # 개인정보 필드 암호화(복호화는 DataKms의 kms:Decrypt로 이미 가능). purpose 표시가 있는 요청만.
  statement {
    sid       = "FieldEncrypt"
    actions   = ["kms:Encrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:purpose"
      values   = local.field_purposes
    }
  }
  # 감지 기기에 줄 섀도 모델 presigned URL 서명용(#634). 서명한 역할에 읽기 권한이 있어야 URL이 동작합니다.
  statement {
    sid       = "ShadowModelRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.apk.arn}/models/fall-shadow/*.onnx"]
  }
  # 관리자 로그인 인증번호 메일을 API가 직접 보냅니다(명세 F-AUTH-10, 부록 B 72번, 12/7 결정).
  # 조건은 worker_regular의 SesSendFromOurDomain과 같습니다.
  statement {
    sid       = "SesSendFromOurDomain"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = ["arn:${local.partition}:ses:${var.region}:${local.account_id}:identity/*"]
    condition {
      test     = "StringLike"
      variable = "ses:FromAddress"
      values   = ["*@${var.domain_name}"]
    }
  }
}

data "aws_iam_policy_document" "worker_emergency" {
  statement {
    sid       = "EmergencyConsumeAndRequeue"
    actions   = distinct(concat(local.sqs_consume, local.sqs_send))
    resources = [aws_sqs_queue.emergency.arn]
  }
  statement {
    sid       = "AddressDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = local.address_context.test
      variable = local.address_context.variable
      values   = local.address_context.values
    }
  }
  # 119 접수 기록 암호화(packages/shared/src/emergency-call/report.ts)
  statement {
    sid       = "EmergencyCallEncrypt"
    actions   = ["kms:Encrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:purpose"
      values   = ["emergency_call"]
    }
  }
}

data "aws_iam_policy_document" "worker_regular" {
  statement {
    sid       = "DataBucketList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.data.arn]
  }
  # 보고서 PDF(Puppeteer)를 만들어 data에 저장하므로 읽기·쓰기 (12/1 결정)
  # 삭제는 보존 기간이 지난 PDF 원본·추출 텍스트 정리용(#482, #153 7번)
  statement {
    sid       = "DataObjectsRW"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [local.data_objects]
  }
  statement {
    sid       = "DataKms"
    actions   = local.kms_data_use
    resources = [aws_kms_key.service.arn]
  }
  # 탈퇴 사용자 전화번호를 빈 값 암호문으로 덮어쓰기(#482). purpose=phone 만
  statement {
    sid       = "PhoneEncrypt"
    actions   = ["kms:Encrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:purpose"
      values   = ["phone"]
    }
  }
  statement {
    sid       = "ReportConsume"
    actions   = local.sqs_consume
    resources = [aws_sqs_queue.report.arn]
  }
  # SES v2 SendEmail(Raw)는 ses:SendEmail·ses:SendRawEmail 권한을 봅니다.
  # 샌드박스에서는 수신자 검증 identity도 권한 대상이라 identity/* 로 두고, 발신 주소를 우리 도메인으로 제한합니다.
  statement {
    sid       = "SesSendFromOurDomain"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = ["arn:${local.partition}:ses:${var.region}:${local.account_id}:identity/*"]
    condition {
      test     = "StringLike"
      variable = "ses:FromAddress"
      values   = ["*@${var.domain_name}"]
    }
  }
}

data "aws_iam_policy_document" "dlq_handler" {
  statement {
    sid       = "EmergencyDlqConsume"
    actions   = local.sqs_consume
    resources = [aws_sqs_queue.emergency_dlq.arn]
  }
  # 1차 발송 실패를 2차로 넘길 때 긴급 큐에 넣습니다(12/2 안건 19번)
  statement {
    sid       = "EmergencySend"
    actions   = local.sqs_send
    resources = [aws_sqs_queue.emergency.arn]
  }
  statement {
    sid       = "AddressDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = local.address_context.test
      variable = local.address_context.variable
      values   = local.address_context.values
    }
  }
  # 119 접수 기록 암호화(packages/shared/src/emergency-call/report.ts)
  statement {
    sid       = "EmergencyCallEncrypt"
    actions   = ["kms:Encrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:purpose"
      values   = ["emergency_call"]
    }
  }
}

data "aws_iam_policy_document" "report_cronjob" {
  statement {
    sid       = "ReportSend"
    actions   = local.sqs_send
    resources = [aws_sqs_queue.report.arn]
  }
}

data "aws_iam_policy_document" "keda_operator" {
  statement {
    sid       = "ReportQueueDepth"
    actions   = ["sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.report.arn]
  }
}

# Nova Lite(Geo 교차 리전), Claude Haiku(Global 교차 리전)만 호출합니다(3.6).
# 교차 리전 추론은 다른 리전의 foundation-model로 라우팅되므로 모델 ARN의 리전은 *입니다.
# 정확한 추론 프로필 ID는 모델 접근 신청 뒤 구축 시 확인합니다.
data "aws_iam_policy_document" "litellm" {
  statement {
    sid     = "InvokeAllowedModels"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = concat(
      [for m in local.bedrock_models : "arn:${local.partition}:bedrock:*::foundation-model/${m}"],
      [for m in local.bedrock_models : "arn:${local.partition}:bedrock:${var.region}:${local.account_id}:inference-profile/*.${m}"],
    )
  }

  # 보고서 RAG 검색용 임베딩(12/3 구상, 풀스택 확정 전). Titan Text Embeddings V2는 서울 리전에
  # 바로 있으므로 교차 리전 없이 서울 모델만 허용합니다. 1024차원으로 pgvector에 저장합니다.
  statement {
    sid       = "InvokeEmbeddingModel"
    actions   = ["bedrock:InvokeModel"]
    resources = ["arn:${local.partition}:bedrock:${var.region}::foundation-model/amazon.titan-embed-text-v2:0"]
  }
}

# vLLM 이 기동할 때 버킷에 가중치가 없으면 Hugging Face 에서 받아 직접 올립니다(SPEC-llm B단계, 12/11). 지우기 권한은 주지 않습니다.
data "aws_iam_policy_document" "vllm" {
  statement {
    sid       = "ModelsList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.models.arn]
  }
  statement {
    sid       = "ModelsReadWrite"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.models.arn}/*"]
  }
}

data "aws_iam_policy_document" "external_secrets" {
  statement {
    sid     = "ReadAppSecrets"
    actions = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [
      "arn:${local.partition}:secretsmanager:${var.region}:${local.account_id}:secret:ai-care/*",
      # RDS가 만든 마스터 비밀(이름이 rds!db-... 라 ai-care/* 에 안 걸림)
      aws_db_instance.main.master_user_secret[0].secret_arn,
    ]
  }
  statement {
    sid       = "DecryptSecrets"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
  }
}

data "aws_iam_policy_document" "obs_rw" {
  statement {
    sid       = "ObsList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.obs.arn]
  }
  statement {
    sid       = "ObsObjectsRW"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.obs.arn}/*"]
  }
}

# MLflow 서버(아티팩트 프록시 모드)만 models 버킷 mlflow/ 를 씁니다. 학습·섀도 Job은 S3 권한 없이 MLflow HTTP로만 올리고 받습니다(SPEC-ml-filter 2장 B).
# models 버킷은 SSE-S3라 KMS 권한이 필요 없습니다.
data "aws_iam_policy_document" "mlflow" {
  statement {
    sid       = "ModelsListMlflow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.models.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["mlflow/*"]
    }
  }
  statement {
    sid       = "ModelsMlflowRW"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.models.arn}/mlflow/*"]
  }
}

# CloudWatch 지표 조회는 리소스 단위 권한을 지원하지 않아 * 입니다.
data "aws_iam_policy_document" "grafana" {
  statement {
    sid       = "ReadMetrics"
    actions   = ["cloudwatch:GetMetricData", "cloudwatch:GetMetricStatistics", "cloudwatch:ListMetrics"]
    resources = ["*"]
  }
}

data "aws_iam_policy_document" "external_dns" {
  statement {
    sid       = "ChangeOurZone"
    actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:ListTagsForResources"]
    resources = [aws_route53_zone.main.arn]
  }
  # 영역 목록 조회는 리소스 단위 권한을 지원하지 않아 * 입니다.
  statement {
    sid       = "ListZones"
    actions   = ["route53:ListHostedZones"]
    resources = ["*"]
  }
}

# --- GitHub Actions OIDC (3.13) ---
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

# 우리 저장소의 main 브랜치에서 실행된 워크플로만 (schedule·workflow_dispatch도 main이면 같은 sub)
data "aws_iam_policy_document" "github_main_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.github_sub_main]
    }
  }
}

# ① ECR 푸시 역할: 우리 저장소들에만 푸시
resource "aws_iam_role" "github_ecr_push" {
  name               = "ai-care-github-ecr-push"
  assume_role_policy = data.aws_iam_policy_document.github_main_trust.json
}

data "aws_iam_policy_document" "github_ecr_push" {
  # 로그인 토큰 발급은 리소스 단위 권한을 지원하지 않아 * 입니다.
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid = "PushOurRepos"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
      "ecr:BatchGetImage",
      "ecr:DescribeImages", # 같은 커밋 태그가 이미 있으면 푸시를 건너뜀(태그 불변이라 재실행이 실패하지 않게, SPEC-ci 2단계)
    ]
    resources = [for r in aws_ecr_repository.this : r.arn]
  }
  # 빌드 실패를 Discord 운영 채널로 알림(infra/scripts/discord-notify.sh)
  statement {
    sid       = "NotifySecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.this["discord/ops-webhook-url"].arn]
  }
  statement {
    sid       = "NotifySecretDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "github_ecr_push" {
  name   = "ai-care-github-ecr-push"
  role   = aws_iam_role.github_ecr_push.id
  policy = data.aws_iam_policy_document.github_ecr_push.json
}

# ② Terraform 역할: 매일 원복·삭제 워크플로 전용.
# 지금은 신뢰 정책과 state 접근, RDS 시작·정지만 둡니다.
# 일회용 묶음(EKS·노드·NAT)에 필요한 권한은 tf-ephemeral에서 확정해 추가하고, 보안팀 검토를 받습니다.
resource "aws_iam_role" "github_terraform" {
  name               = "ai-care-github-terraform"
  assume_role_policy = data.aws_iam_policy_document.github_main_trust.json
}

data "aws_iam_policy_document" "github_terraform" {
  statement {
    sid       = "StateList"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.partition}:s3:::${local.state_bucket}"]
  }
  statement {
    sid       = "StateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:${local.partition}:s3:::${local.state_bucket}/*"]
  }
  statement {
    sid       = "StateKms"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [data.aws_kms_alias.state.target_key_arn]
  }
  statement {
    sid       = "RdsStartStop"
    actions   = ["rds:StartDBInstance", "rds:StopDBInstance", "rds:DescribeDBInstances"]
    resources = [aws_db_instance.main.arn]
  }
}

resource "aws_iam_role_policy" "github_terraform" {
  name   = "ai-care-github-terraform"
  role   = aws_iam_role.github_terraform.id
  policy = data.aws_iam_policy_document.github_terraform.json
}

# ②-2 Terraform 역할: 일회용 묶음(EKS·노드·NAT) 만들기·지우기와 원복·삭제 스크립트(SPEC-ci "GitHub Terraform 역할 권한").
# 범위는 12/7 삭제·12/8 원복 때 실제로 부른 API(CloudTrail)에서 뽑았습니다.
# IAM 은 정해진 이름의 역할만 만들고, 붙일 정책도 AWS 관리형 4개로 묶어 권한 상승을 막습니다.
locals {
  eks_arn_prefix = "arn:${local.partition}:eks:${var.region}:${local.account_id}"
  ephemeral_role_arns = [
    for p in ["ai-care-cluster-*", "app-eks-node-group-*", "gpu-eks-node-group-*", "media-eks-node-group-*"] :
    "arn:${local.partition}:iam::${local.account_id}:role/${p}"
  ]
  ephemeral_role_policy_arns = [
    for p in ["AmazonEKSClusterPolicy", "AmazonEKSWorkerNodePolicy", "AmazonEKS_CNI_Policy", "AmazonEC2ContainerRegistryReadOnly"] :
    "arn:${local.partition}:iam::aws:policy/${p}"
  ]
}

data "aws_iam_policy_document" "github_terraform_ephemeral" {
  statement {
    sid = "EksClusterAiCare"
    actions = [
      "eks:CreateCluster", "eks:DeleteCluster", "eks:DescribeCluster", "eks:UpdateClusterConfig",
      "eks:TagResource", "eks:UntagResource", "eks:ListTagsForResource",
      "eks:CreateNodegroup", "eks:DeleteNodegroup", "eks:DescribeNodegroup", "eks:ListNodegroups", "eks:UpdateNodegroupConfig",
      "eks:CreateAddon", "eks:DeleteAddon", "eks:DescribeAddon", "eks:ListAddons", "eks:UpdateAddon",
      "eks:CreateAccessEntry", "eks:DeleteAccessEntry", "eks:DescribeAccessEntry", "eks:ListAccessEntries",
      "eks:AssociateAccessPolicy", "eks:DisassociateAccessPolicy", "eks:ListAssociatedAccessPolicies",
      "eks:CreatePodIdentityAssociation", "eks:DeletePodIdentityAssociation", "eks:DescribePodIdentityAssociation",
      "eks:UpdatePodIdentityAssociation", "eks:ListPodIdentityAssociations",
    ]
    resources = [
      "${local.eks_arn_prefix}:cluster/ai-care",
      "${local.eks_arn_prefix}:nodegroup/ai-care/*",
      "${local.eks_arn_prefix}:addon/ai-care/*",
      "${local.eks_arn_prefix}:access-entry/ai-care/*",
      "${local.eks_arn_prefix}:podidentityassociation/ai-care/*",
    ]
  }
  statement {
    sid       = "EksRead"
    actions   = ["eks:DescribeAddonVersions", "eks:DescribeAddonConfiguration", "eks:ListClusters", "eks:ListAccessPolicies"]
    resources = ["*"]
  }
  statement {
    sid       = "ReadOnlyLookups"
    actions   = ["ec2:Describe*", "elasticloadbalancing:Describe*", "elasticache:Describe*", "elasticache:ListTagsForResource"]
    resources = ["*"]
  }
  # ElastiCache Valkey 복제 그룹·서브넷 그룹(ephemeral/elasticache.tf, 12/15). 이름 ai-care-redis 만
  statement {
    sid = "ElastiCacheAiCareRedis"
    actions = [
      "elasticache:CreateReplicationGroup", "elasticache:DeleteReplicationGroup", "elasticache:ModifyReplicationGroup",
      "elasticache:CreateCacheSubnetGroup", "elasticache:DeleteCacheSubnetGroup", "elasticache:ModifyCacheSubnetGroup",
      "elasticache:AddTagsToResource", "elasticache:RemoveTagsFromResource",
    ]
    resources = [
      "arn:${local.partition}:elasticache:${var.region}:${local.account_id}:replicationgroup:ai-care-redis",
      "arn:${local.partition}:elasticache:${var.region}:${local.account_id}:cluster:ai-care-redis-*",
      "arn:${local.partition}:elasticache:${var.region}:${local.account_id}:subnetgroup:ai-care-redis",
    ]
  }
  # CreateReplicationGroup 은 요청에 적지 않은 참조 리소스(파라미터 그룹 등)를 <종류>:* 로 권한 검사함(12/15 infra-up 403, parametergroup:*).
  # 만들기 동작 하나에만, 참조만 하는 리소스 종류에만 엽니다. 복제 그룹 ARN 은 위 문장처럼 ai-care-redis 만 허용되므로 다른 이름은 여전히 못 만듦
  statement {
    sid     = "ElastiCacheCreateReferencedResources"
    actions = ["elasticache:CreateReplicationGroup"]
    resources = [
      for t in ["parametergroup", "usergroup", "user", "snapshot", "securitygroup", "globalreplicationgroup"] :
      "arn:${local.partition}:elasticache:${var.region}:${local.account_id}:${t}:*"
    ]
  }
  # 계정에서 ElastiCache 를 처음 만들 때 서비스 연결 역할이 필요함. ElastiCache 용 하나만
  statement {
    sid       = "ElastiCacheServiceLinkedRole"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/elasticache.amazonaws.com/AWSServiceRoleForElastiCache"]
    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values   = ["elasticache.amazonaws.com"]
    }
  }
  statement {
    sid = "Ec2EphemeralNetworkAndNodes"
    actions = [
      "ec2:AllocateAddress", "ec2:ReleaseAddress", "ec2:AssociateAddress", "ec2:DisassociateAddress",
      "ec2:CreateNatGateway", "ec2:DeleteNatGateway",
      "ec2:CreateRoute", "ec2:DeleteRoute", "ec2:ReplaceRoute",
      "ec2:CreateSecurityGroup", "ec2:DeleteSecurityGroup",
      "ec2:AuthorizeSecurityGroupIngress", "ec2:AuthorizeSecurityGroupEgress",
      "ec2:RevokeSecurityGroupIngress", "ec2:RevokeSecurityGroupEgress", "ec2:ModifySecurityGroupRules",
      "ec2:CreateLaunchTemplate", "ec2:CreateLaunchTemplateVersion", "ec2:ModifyLaunchTemplate", "ec2:DeleteLaunchTemplate",
      "ec2:RunInstances", "ec2:CreateTags", "ec2:DeleteTags",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.region]
    }
  }
  # 밤 삭제 때 VPC CNI 가 못 지우고 남긴 ENI 정리(teardown.sh 5-1). CNI 가 ai-care 클러스터 태그를 붙인 것만
  statement {
    sid       = "Ec2DeleteOrphanCniEni"
    actions   = ["ec2:DeleteNetworkInterface"]
    resources = ["arn:${local.partition}:ec2:${var.region}:${local.account_id}:network-interface/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/cluster.k8s.amazonaws.com/name"
      values   = ["ai-care"]
    }
  }
  statement {
    sid = "IamEphemeralRoles"
    actions = [
      "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:TagRole", "iam:UntagRole",
      "iam:ListRolePolicies", "iam:GetRolePolicy", "iam:ListAttachedRolePolicies", "iam:ListInstanceProfilesForRole",
    ]
    resources = local.ephemeral_role_arns
  }
  statement {
    sid       = "IamAttachEksManagedPoliciesOnly"
    actions   = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
    resources = local.ephemeral_role_arns
    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = local.ephemeral_role_policy_arns
    }
  }
  statement {
    sid       = "PassEphemeralRolesToEksEc2"
    actions   = ["iam:PassRole"]
    resources = local.ephemeral_role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["eks.amazonaws.com", "ec2.amazonaws.com"]
    }
  }
  statement {
    sid       = "PassPodRolesToPodIdentity"
    actions   = ["iam:PassRole"]
    resources = concat([for r in aws_iam_role.pod : r.arn], [aws_iam_role.ebs_csi.arn])
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["pods.eks.amazonaws.com"]
    }
  }
  # Pod Identity 연결을 만들 때 역할을 조회하고, 세션 정보(aws_iam_session_context)로 자기 역할을 읽음
  statement {
    sid       = "GetPodRolesAndSelf"
    actions   = ["iam:GetRole"]
    resources = concat([for r in aws_iam_role.pod : r.arn], [aws_iam_role.ebs_csi.arn, aws_iam_role.github_terraform.arn])
  }
  # EKS가 클러스터·노드 그룹을 만들 때 호출자 권한으로 서비스 연결 역할(SLR)이 있는지 확인함(12/9 infra-up 노드 그룹 생성 실패)
  statement {
    sid     = "GetEksServiceLinkedRoles"
    actions = ["iam:GetRole"]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/eks.amazonaws.com/AWSServiceRoleForAmazonEKS",
      "arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/eks-nodegroup.amazonaws.com/AWSServiceRoleForAmazonEKSNodegroup",
    ]
  }
  statement {
    sid     = "ScriptSecrets"
    actions = ["secretsmanager:GetSecretValue"]
    # redis/password: ephemeral/elasticache.tf 가 ElastiCache AUTH 토큰으로 읽음(write-only, state 에 남지 않음)
    resources = [for k in ["argocd/repo-key", "discord/ops-webhook-url", "redis/password"] : aws_secretsmanager_secret.this[k].arn]
  }
  statement {
    sid       = "ScriptSecretsDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }
  statement {
    sid       = "EksAmiLookup"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:${local.partition}:ssm:${var.region}::parameter/aws/service/eks/*"]
  }
}

resource "aws_iam_role_policy" "github_terraform_ephemeral" {
  name   = "ai-care-github-terraform-ephemeral"
  role   = aws_iam_role.github_terraform.id
  policy = data.aws_iam_policy_document.github_terraform_ephemeral.json
}

# 팀원 IAM 사용자(fs·sec 그룹)의 MFA 정책. 12/1 콘솔로 만든 ForceMFA 를 terraform 으로 가져옴(12/18)
# (terraform import 로 state 에 가져옴) 원래 허용 문 3개뿐이라 이름과 달리 MFA 를 강제하지 않았음 → BlockUnlessMFA(AWS 문서의 표준 Deny)를 더함
# MFA 없이 로그인한 세션은 MFA 등록·MFA 세션 받기·비밀번호 변경만 됨. CLI 는 sts get-session-token 으로 MFA 세션을 받아야 함
# 그룹·사용자와 아래 team_cli_login 밖의 그룹 연결은 계속 콘솔 관리. 되돌리기: BlockUnlessMFA 문을 지우고 apply
resource "aws_iam_policy" "force_mfa" {
  name        = "ForceMFA"
  description = "Allow only MFA setup and password change until MFA is enabled"
  policy      = data.aws_iam_policy_document.force_mfa.json
}

data "aws_iam_policy_document" "force_mfa" {
  statement {
    sid = "AllowAccountAndIamRead"
    actions = [
      "iam:GetAccountPasswordPolicy", "iam:GetAccountSummary", "iam:ListVirtualMFADevices", "iam:ListUsers",
      "account:GetAccountInformation", "account:GetContactInformation", "account:GetAlternateContact",
      "billing:GetSellerOfRecord", "billing:GetIAMAccessPreference", "billing:GetContractInformation",
    ]
    resources = ["*"]
  }

  statement {
    sid = "AllowManageOwnUserCredentials"
    actions = [
      "iam:Get*", "iam:List*", "iam:ChangePassword", "iam:*LoginProfile", "iam:*AccessKey*", "iam:*MFADevice",
      "iam:*SSHPublicKey*", "iam:*ServiceSpecificCredential*", "iam:*SigningCertificate*", "iam:TagUser", "iam:UntagUser",
    ]
    resources = ["arn:aws:iam::*:user/$${aws:username}"]
  }

  statement {
    sid       = "AllowManageOwnVirtualMFA"
    actions   = ["iam:CreateVirtualMFADevice", "iam:DeleteVirtualMFADevice"]
    resources = ["arn:aws:iam::*:mfa/*"]
  }

  statement {
    sid    = "BlockUnlessMFA"
    effect = "Deny"
    not_actions = [
      "iam:CreateVirtualMFADevice", "iam:EnableMFADevice", "iam:GetUser", "iam:GetMFADevice",
      "iam:ListMFADevices", "iam:ListVirtualMFADevices", "iam:ResyncMFADevice", "sts:GetSessionToken",
      "iam:ChangePassword", "iam:GetAccountPasswordPolicy",
    ]
    resources = ["*"]
    condition {
      test     = "BoolIfExists"
      variable = "aws:MultiFactorAuthPresent"
      values   = ["false"]
    }
  }
}

# 팀원이 `aws login`(CLI 브라우저 로그인)을 쓰는 데 필요한 권한. 없으면 비밀번호·MFA 를 통과해도 로그인이 거부됨(12/22 fs01)
# signin:AuthorizeOAuth2Access·CreateOAuth2Token 두 개뿐이고 AWS 리소스 권한은 늘지 않음. 되돌리기: 이 블록을 지우고 apply
resource "aws_iam_group_policy_attachment" "team_cli_login" {
  for_each = toset(["fs", "sec"])

  group      = each.key
  policy_arn = "arn:${local.partition}:iam::aws:policy/SignInLocalDevelopmentAccess"
}
