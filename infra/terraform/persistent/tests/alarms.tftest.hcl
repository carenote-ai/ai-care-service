# 운영 알림 두 번째 경로(SNS·CloudWatch 경보) 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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


run "ops_alarms" {
  command = plan

  variables {
    ops_alert_emails = ["ops@example.com"]
  }

  assert {
    condition     = aws_sns_topic_subscription.ops_email["ops@example.com"].protocol == "email"
    error_message = "운영 메일 구독이 email 프로토콜이어야 합니다"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.emergency_queue_age.threshold == 60 &&
      aws_cloudwatch_metric_alarm.emergency_queue_age.dimensions.QueueName == "ai-care-emergency" &&
      aws_cloudwatch_metric_alarm.emergency_queue_age.treat_missing_data == "notBreaching"
    )
    error_message = "긴급 큐 적체 경보는 ai-care-emergency 큐, 60초, 데이터 없음=정상이어야 합니다"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.emergency_dlq_age.threshold == 120 &&
      aws_cloudwatch_metric_alarm.emergency_dlq_age.dimensions.QueueName == "ai-care-emergency-dlq"
    )
    error_message = "긴급 DLQ 적체 경보는 ai-care-emergency-dlq 큐, 120초여야 합니다"
  }

  assert {
    condition     = !contains(aws_db_event_subscription.rds.event_categories, "notification")
    error_message = "매일 정지·시작 알림(notification)은 구독하지 않아야 합니다"
  }
}
