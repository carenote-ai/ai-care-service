# Secrets Manager 보관함 9개 (인프라 3.16). 이름은 ai-care/<용도>.
# 보관함(껍데기)만 Terraform으로 만듭니다.
# aws_secretsmanager_secret_version은 만들지 않습니다. 값을 Terraform으로 넣으면
# 비밀이 state 파일에 남기 때문입니다. 값은 인프라 담당이 AWS CLI로 직접 넣습니다.
resource "aws_secretsmanager_secret" "this" {
  for_each = toset([
    "api/jwt-key",
    "api/device-token-key",
    "fcm/service-account",
    "livekit/api",
    "litellm/master-key",
    "redis/password",
    "discord/ops-webhook-url",
    "argocd/admin-password",
    "grafana/admin-password",
  ])

  name                    = "ai-care/${each.key}"
  kms_key_id              = aws_kms_key.service.arn
  recovery_window_in_days = 7
}
