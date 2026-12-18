# 밤 삭제·아침 원복·삭제 예고를 정해진 KST 시각에 실행(12/10 사용자 결정).
# GitHub 예약 실행(schedule)은 8~15시간 늦거나 빠져(12/9 실측, schedule-probe) 비용과 직결되는 삭제를 맡길 수 없음.
# 흐름: EventBridge Scheduler(Asia/Seoul) → Lambda infra-dispatch → GitHub API workflow_dispatch(기존 infra-* 워크플로 그대로)
# 비용: Scheduler·Lambda 무료 한도 안, 토큰 보관함 월 약 $0.40. 운영이 끝나면 이 파일과 보관함 github/dispatch-token 을 지움

locals {
  # 이름 → [cron(Asia/Seoul), 워크플로, 입력]
  infra_schedules = {
    notice-1730   = ["cron(30 17 * * ? *)", "infra-notice.yml", { kind = "evening" }]
    notice-1800   = ["cron(0 18 * * ? *)", "infra-notice.yml", { kind = "reminder" }]
    notice-2000   = ["cron(0 20 * * ? *)", "infra-notice.yml", { kind = "reminder" }]
    notice-2200   = ["cron(0 22 * * ? *)", "infra-notice.yml", { kind = "reminder" }]
    notice-2330   = ["cron(30 23 * * ? *)", "infra-notice.yml", { kind = "final" }]
    down-2359     = ["cron(59 23 * * ? *)", "infra-down.yml", { trigger = "scheduler" }]
    up-0830-weekd = ["cron(30 8 ? * MON-FRI *)", "infra-up.yml", { trigger = "scheduler" }]
  }
}

data "archive_file" "infra_dispatch" {
  type        = "zip"
  source_file = "${path.module}/lambda/infra_dispatch.py"
  output_path = "${path.module}/.build/infra_dispatch.zip"
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "infra_dispatch" {
  name               = "ai-care-infra-dispatch"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

# 토큰·Discord 주소 보관함 2개 읽기, 그 복호화(Secrets Manager 경유만), 자기 로그 쓰기만
data "aws_iam_policy_document" "infra_dispatch" {
  statement {
    sid     = "ReadTokens"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      aws_secretsmanager_secret.this["github/dispatch-token"].arn,
      aws_secretsmanager_secret.this["discord/ops-webhook-url"].arn,
    ]
  }
  statement {
    sid       = "DecryptViaSecretsManager"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.service.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.infra_dispatch.arn}:*"]
  }
}

resource "aws_iam_role_policy" "infra_dispatch" {
  name   = "infra-dispatch"
  role   = aws_iam_role.infra_dispatch.id
  policy = data.aws_iam_policy_document.infra_dispatch.json
}

resource "aws_cloudwatch_log_group" "infra_dispatch" {
  name              = "/aws/lambda/ai-care-infra-dispatch"
  retention_in_days = 14
  kms_key_id        = aws_kms_key.logs.arn # 로그 전용 키(logs.tf, #900 AWS-0017)
}

resource "aws_lambda_function" "infra_dispatch" {
  function_name    = "ai-care-infra-dispatch"
  role             = aws_iam_role.infra_dispatch.arn
  runtime          = "python3.13"
  handler          = "infra_dispatch.handler"
  filename         = data.archive_file.infra_dispatch.output_path
  source_code_hash = data.archive_file.infra_dispatch.output_base64sha256
  timeout          = 30
  memory_size      = 128

  environment {
    variables = {
      GITHUB_TOKEN_SECRET    = aws_secretsmanager_secret.this["github/dispatch-token"].name
      DISCORD_WEBHOOK_SECRET = aws_secretsmanager_secret.this["discord/ops-webhook-url"].name
    }
  }

  depends_on = [aws_cloudwatch_log_group.infra_dispatch, aws_iam_role_policy.infra_dispatch]
}

data "aws_iam_policy_document" "scheduler_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "infra_scheduler" {
  name               = "ai-care-infra-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust.json
}

resource "aws_iam_role_policy" "infra_scheduler" {
  name = "invoke-infra-dispatch"
  role = aws_iam_role.infra_scheduler.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.infra_dispatch.arn }]
  })
}

resource "aws_scheduler_schedule_group" "infra" {
  name = "ai-care-infra"
}

resource "aws_scheduler_schedule" "infra" {
  for_each = local.infra_schedules

  name                         = each.key
  group_name                   = aws_scheduler_schedule_group.infra.name
  schedule_expression          = each.value[0]
  schedule_expression_timezone = "Asia/Seoul"

  flexible_time_window {
    mode = "OFF" # 정한 시각에 바로(흩뜨리지 않음)
  }

  target {
    arn      = aws_lambda_function.infra_dispatch.arn
    role_arn = aws_iam_role.infra_scheduler.arn
    input    = jsonencode({ workflow = each.value[1], inputs = each.value[2] })

    retry_policy {
      maximum_event_age_in_seconds = 900 # 15분 안에만 다시 시도(늦은 삭제·원복 방지)
      maximum_retry_attempts       = 3
    }
  }
}
