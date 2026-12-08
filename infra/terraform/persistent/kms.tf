# 서비스 데이터용 KMS 키 (인프라 3.10, 3.16).
# S3 data 버킷, Secrets Manager, RDS 저장 암호화에 씁니다.
# 키 정책은 따로 쓰지 않습니다. 기본 정책으로 계정 IAM 정책에 권한을 위임합니다.
resource "aws_kms_key" "service" {
  description             = "ai-care 서비스 데이터(S3 data, Secrets Manager, RDS)"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  # 지우면 이 키로 암호화한 주소·연락처·119 기록을 영영 풀 수 없습니다(RDS·S3와 같이 보호).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "service" {
  name          = "alias/ai-care-service"
  target_key_id = aws_kms_key.service.key_id
}
