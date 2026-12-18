# Secrets Manager 보관함 25개 (인프라 3.16). 이름은 ai-care/<용도>.
# 보관함(껍데기)만 Terraform으로 만듭니다.
# aws_secretsmanager_secret_version은 만들지 않습니다. 값을 Terraform으로 넣으면
# 비밀이 state 파일에 남기 때문입니다. 값은 인프라 담당이 AWS CLI로 직접 넣습니다.
resource "aws_secretsmanager_secret" "this" {
  for_each = toset([
    "api/jwt-key",
    "api/db", # 앱 DB 계정 app 비밀번호(SPEC-apps 결정 1). DB_URL에 그대로 들어가므로 hex 문자열
    "api/device-token-key",
    "fcm/service-account",
    "livekit/api",
    "litellm/master-key",
    "litellm/salt-key",   # LiteLLM이 DB에 저장하는 자격 증명 암호화 키. 한 번 정하면 바꾸지 않음(SPEC-llm)
    "litellm/db",         # LiteLLM 사용량·가상 키 저장용 RDS 계정 litellm(SPEC-llm 결정 3)
    "litellm/worker-key", # 정기 워커용 LiteLLM 가상 키(report 모델만). LiteLLM이 발급(SPEC-llm)
    "vllm/api-key",       # vLLM 서버 API 키. LiteLLM만 알고 vLLM 을 부름(#899). hex 문자열
    "redis/password",
    "discord/ops-webhook-url",
    "discord/app-ops-webhook-url", # 앱 운영 알림 채널(PR #750). 인프라 알림은 위 ops-webhook-url 그대로
    "discord/mock119-webhook-url", # 모의 119 신고 채널(시연용 예외). 값은 보안 확인 뒤 넣음(풀스택 답변 3)
    "argocd/admin-password",
    "argocd/repo-key", # ai-care-deploy 읽기용 GitHub App 자격 증명(JSON). apply 후 스크립트가 ArgoCD에 넣음(SPEC-gitops 열린 질문 1)
    "grafana/admin-password",
    "grafana/db",            # Grafana 내부 저장소용 RDS 계정(DB 이름 grafana, 인프라 3.15)
    "seed/accounts",         # 시드 계정 비밀번호(JSON). 손으로 실행하는 시드 Job만 씀(풀스택 답변 5)
    "grafana/ro-db",         # Grafana 대시보드가 앱 DB를 읽는 계정 grafana_ro(SELECT만, #216 ③)
    "ml/db",                 # ML Job 계정 ml_job(12/6 결정 3)
    "mlflow/db",             # MLflow 서버 계정 mlflow(DB 이름 mlflow). db-init 이 만듦(SPEC-ml-filter 4.2)
    "github/dispatch-token", # EventBridge Scheduler → Lambda 가 infra-* 워크플로를 실행할 fine-grained 토큰(Actions 쓰기, 이 저장소만). scheduler.tf
    "pseudonym/hmac-key",    # PSEUDONYM_HMAC_KEY. 보고서·질문을 LLM에 보내기 전 이름 가명 처리(명세 8장)
    "ml/pseudonym-id-key",   # 학습용 뷰의 대상자 가명 ID용 HMAC 키(#642). db-init 이 DB 표 ml_private.pseudonym_key 에 넣음. 바꾸면 가명 ID 가 모두 바뀌어 유출·학습 자료 재구축 때만 바꿈
  ])

  name                    = "ai-care/${each.key}"
  kms_key_id              = aws_kms_key.service.arn
  recovery_window_in_days = 7
}
