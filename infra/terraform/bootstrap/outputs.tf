output "state_bucket" {
  description = "state 버킷 이름 (다른 묶음의 -backend-config=bucket= 값)"
  value       = aws_s3_bucket.state.bucket
}

output "state_kms_key_arn" {
  description = "state 암호화용 KMS 키 ARN"
  value       = aws_kms_key.state.arn
}
