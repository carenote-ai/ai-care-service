# 운영 알림의 두 번째 경로 (12/2 안건 25번, 인프라 3.15)
# Discord 알림은 클러스터 안(Alertmanager, DLQ 처리기)에서 나가므로 클러스터가 통째로 멈추면 함께 멈춥니다.
# 그래서 클러스터 밖의 CloudWatch 경보·RDS 이벤트가 SNS로 운영팀 메일에 보냅니다. 고객에게는 보내지 않습니다.

# 알림에 사건 ID·개인정보가 없고(큐 이름, 수치만), CloudWatch 경보는 기본 키 정책의 KMS 키로 암호화된 토픽에 보낼 수 없어 암호화하지 않습니다.
# trivy:ignore:AWS-0095
resource "aws_sns_topic" "ops_alerts" {
  name = "ai-care-ops-alerts"
}

resource "aws_sns_topic_subscription" "ops_email" {
  for_each  = toset(var.ops_alert_emails)
  topic_arn = aws_sns_topic.ops_alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

# 긴급 큐 적체: 가장 오래된 메시지가 60초 넘게 남음 (3.15 11번 규칙과 같은 기준)
# 메시지가 없으면 지표가 없으므로 정상으로 봅니다.
resource "aws_cloudwatch_metric_alarm" "emergency_queue_age" {
  alarm_name          = "ai-care-emergency-queue-age"
  alarm_description   = "긴급 큐의 가장 오래된 메시지가 60초를 넘었습니다. 긴급 워커가 메시지를 꺼내지 못하고 있습니다."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.emergency.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 60
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.ops_alerts.arn]
  ok_actions          = [aws_sns_topic.ops_alerts.arn]
}

# 긴급 DLQ 적체: DLQ 처리기가 2분 넘게 치우지 못한 메시지가 있음 (처리기 2대가 모두 멈춘 경우 등)
resource "aws_cloudwatch_metric_alarm" "emergency_dlq_age" {
  alarm_name          = "ai-care-emergency-dlq-age"
  alarm_description   = "긴급 DLQ의 가장 오래된 메시지가 120초를 넘었습니다. DLQ 처리기가 동작하지 않거나 DB가 멈췄을 수 있습니다."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.emergency_dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 120
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.ops_alerts.arn]
  ok_actions          = [aws_sns_topic.ops_alerts.arn]
}

# RDS 장애·장애 조치. 매일 정지·시작 알림(notification)은 넣지 않습니다.
resource "aws_db_event_subscription" "rds" {
  name             = "ai-care-rds-events"
  sns_topic        = aws_sns_topic.ops_alerts.arn
  source_type      = "db-instance"
  source_ids       = [aws_db_instance.main.identifier]
  event_categories = ["failure", "failover", "low storage"]
}
