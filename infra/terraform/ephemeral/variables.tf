variable "region" {
  description = "AWS 리전"
  type        = string
  default     = "ap-northeast-2"
}

variable "cluster_name" {
  description = "EKS 클러스터 이름 (리소스 이름 규칙 ai-care-<용도>의 기준)"
  type        = string
  default     = "ai-care"
}

variable "kubernetes_version" {
  description = "EKS Kubernetes 버전 (12/4 결정: 1.36, 인프라 7장 #11)"
  type        = string
  default     = "1.36"
}

variable "admin_user_name" {
  description = "클러스터 관리자로 넣을 인프라 IAM 사용자 이름 (ARN은 계정 ID로 만듭니다)"
  type        = string
  default     = "stu01"
}
