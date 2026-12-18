# 보안 로그(#900 F7)와 로그 암호화 키(#900 AWS-0017)

# EKS 제어부 로그 그룹. 클러스터는 밤마다 지웠다 다시 만들어서(tf-ephemeral)
# 로그 그룹을 클러스터와 함께 두면 기록이 매일 사라짐. 그래서 이 묶음에 두고, 켜는 것(로그 종류)은 ephemeral eks.tf 가 함
# 이름은 EKS 가 정함(/aws/eks/<클러스터>/cluster). 없으면 EKS 가 보관 기한 없이 직접 만들므로 클러스터보다 먼저 있어야 함
resource "aws_cloudwatch_log_group" "eks_cluster" {
  name              = "/aws/eks/ai-care/cluster"
  retention_in_days = 7
  kms_key_id        = aws_kms_key.logs.arn
}

# 로그 그룹 전용 KMS 키. 감사·흐름 로그는 누가 무엇을 했는지와 내부 통신 기록이라 우리가 통제하는 키로 암호화함
# 서비스 키(kms.tf)와 나눈 이유: CloudWatch Logs 가 쓰려면 키 정책에 로그 서비스를 넣어야 하는데,
# 서비스 키는 주소·연락처·119 기록용이라 권한을 섞지 않음
resource "aws_kms_key" "logs" {
  description             = "ai-care CloudWatch 로그 그룹 암호화"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.logs_kms.json
}

resource "aws_kms_alias" "logs" {
  name          = "alias/ai-care-logs"
  target_key_id = aws_kms_key.logs.key_id
}

data "aws_iam_policy_document" "logs_kms" {
  # 기본 키 정책과 같음: 계정 IAM 정책으로 키 관리 권한을 줌
  statement {
    sid       = "AccountIamPolicies"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${local.account_id}:root"]
    }
  }

  # CloudWatch Logs 가 이 계정·리전의 로그 그룹을 암호화할 때만 씀(AWS 문서의 암호화 컨텍스트 조건)
  statement {
    sid       = "CloudWatchLogsInThisAccount"
    actions   = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.${var.region}.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "kms:EncryptionContext:aws:logs:arn"
      values   = ["arn:${data.aws_partition.current.partition}:logs:${var.region}:${local.account_id}:log-group:*"]
    }
  }
}
