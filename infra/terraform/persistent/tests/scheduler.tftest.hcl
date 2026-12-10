# 예약 실행(EventBridge Scheduler → Lambda) 시험. AWS를 호출하지 않고 mock provider로 plan만 돌립니다.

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

run "infra_schedules" {
  command = plan

  # 7개: 예고 5(17:30, 18·20·22시, 23:30), 삭제 23:59, 평일 원복 08:30
  assert {
    condition     = length(aws_scheduler_schedule.infra) == 7
    error_message = "예약은 7개여야 합니다."
  }
  # KST 기준, 흩뜨리지 않음, 늦은 재시도는 15분 안에서만(늦은 삭제·원복 방지)
  assert {
    condition = alltrue([for s in values(aws_scheduler_schedule.infra) :
      s.schedule_expression_timezone == "Asia/Seoul"
      && s.flexible_time_window[0].mode == "OFF"
    && s.target[0].retry_policy[0].maximum_event_age_in_seconds <= 900])
    error_message = "예약은 Asia/Seoul, flexible OFF, 재시도 15분 이내여야 합니다."
  }
  assert {
    condition     = aws_scheduler_schedule.infra["down-2359"].schedule_expression == "cron(59 23 * * ? *)"
    error_message = "삭제는 매일 23:59 KST여야 합니다."
  }
  assert {
    condition     = aws_scheduler_schedule.infra["up-0830-weekd"].schedule_expression == "cron(30 8 ? * MON-FRI *)"
    error_message = "원복은 평일 08:30 KST여야 합니다."
  }
}
