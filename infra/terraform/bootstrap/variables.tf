variable "region" {
  description = "AWS 리전"
  type        = string
  default     = "ap-northeast-2"
}

variable "admin_principal_arns" {
  description = "state 버킷에 접근할 수 있는 주체의 ARN 목록(인프라 IAM 사용자, GitHub Terraform 역할). 계정 루트는 항상 예외로 허용됩니다."
  type        = list(string)
}
