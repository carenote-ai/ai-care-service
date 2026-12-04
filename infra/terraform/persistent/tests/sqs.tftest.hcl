# SQS 큐 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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
}

# dns.tf의 import는 mock provider로 가져올 수 없어 가짜 영역으로 대신합니다.
override_resource {
  target = aws_route53_zone.main
  values = {
    zone_id = "Z0000000000000000000"
  }
}

# ses.tf의 import도 같은 이유로 가짜 값으로 대신합니다.
override_resource {
  target = aws_sesv2_email_identity.domain
  values = {
    dkim_signing_attributes = { tokens = ["token0", "token1", "token2"] }
  }
}

override_resource {
  target = aws_route53_record.ses_dkim
}

override_resource {
  target = aws_route53_record.dmarc
}


variables {
  domain_name = "example.com"
}

run "sqs_queues" {
  command = plan

  # redrive_policy는 DLQ ARN을 써서 만들어지므로, plan 단계에서 ARN을 알 수 있게 임의 값을 줍니다.
  # 비교는 maxReceiveCount만 하므로 ARN 값 자체는 중요하지 않습니다.
  override_resource {
    target          = aws_sqs_queue.emergency_dlq
    override_during = plan
    values = {
      arn = "arn:aws:sqs:ap-northeast-2:000000000000:ai-care-emergency-dlq"
    }
  }

  override_resource {
    target          = aws_sqs_queue.report_dlq
    override_during = plan
    values = {
      arn = "arn:aws:sqs:ap-northeast-2:000000000000:ai-care-report-dlq"
    }
  }

  # 가시성 시간
  assert {
    condition     = aws_sqs_queue.emergency.visibility_timeout_seconds == 30
    error_message = "긴급 큐 가시성은 30초여야 합니다."
  }

  assert {
    condition     = aws_sqs_queue.report.visibility_timeout_seconds == 300
    error_message = "보고서 큐 가시성은 300초여야 합니다."
  }

  assert {
    condition     = aws_sqs_queue.emergency_dlq.visibility_timeout_seconds == 300
    error_message = "긴급 DLQ 가시성은 300초여야 합니다."
  }

  assert {
    condition     = aws_sqs_queue.report_dlq.visibility_timeout_seconds == 300
    error_message = "보고서 DLQ 가시성은 300초여야 합니다."
  }

  # 보존 기간
  assert {
    condition     = aws_sqs_queue.emergency.message_retention_seconds == 345600 && aws_sqs_queue.report.message_retention_seconds == 345600
    error_message = "본 큐 보존 기간은 4일(345600초)이어야 합니다."
  }

  assert {
    condition     = aws_sqs_queue.emergency_dlq.message_retention_seconds == 1209600 && aws_sqs_queue.report_dlq.message_retention_seconds == 1209600
    error_message = "DLQ 보존 기간은 14일(1209600초)이어야 합니다."
  }

  # 암호화 (SQS 관리형 SSE)
  assert {
    condition     = aws_sqs_queue.emergency.sqs_managed_sse_enabled && aws_sqs_queue.report.sqs_managed_sse_enabled && aws_sqs_queue.emergency_dlq.sqs_managed_sse_enabled && aws_sqs_queue.report_dlq.sqs_managed_sse_enabled
    error_message = "네 큐 모두 SQS 관리형 SSE가 켜져 있어야 합니다."
  }

  # 재전송 정책: maxReceiveCount 3
  assert {
    condition     = jsondecode(aws_sqs_queue.emergency.redrive_policy).maxReceiveCount == 3
    error_message = "긴급 큐 maxReceiveCount는 3이어야 합니다."
  }

  assert {
    condition     = jsondecode(aws_sqs_queue.report.redrive_policy).maxReceiveCount == 3
    error_message = "보고서 큐 maxReceiveCount는 3이어야 합니다."
  }
}
