# 작업 큐 4개 (인프라 3.8). 값은 infra/local/elasticmq.conf와 같아야 합니다.
# 긴급 큐는 가시성 30초, 보고서 큐는 300초입니다.
# 실패한 메시지는 3번 받은 뒤 각 DLQ로 옮깁니다.

# 긴급 호출 큐 (처리 제한 시간 짧음)
resource "aws_sqs_queue" "emergency" {
  name                       = "ai-care-emergency"
  visibility_timeout_seconds = 30
  message_retention_seconds  = 345600 # 4일
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.emergency_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "emergency_dlq" {
  name                       = "ai-care-emergency-dlq"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 1209600 # 14일
  sqs_managed_sse_enabled    = true
}

# 보고서 생성 큐
resource "aws_sqs_queue" "report" {
  name                       = "ai-care-report"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 345600 # 4일
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.report_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "report_dlq" {
  name                       = "ai-care-report-dlq"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 1209600 # 14일
  sqs_managed_sse_enabled    = true
}
