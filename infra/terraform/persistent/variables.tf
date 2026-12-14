variable "region" {
  description = "AWS 리전"
  type        = string
  default     = "ap-northeast-2"
}

variable "domain_name" {
  description = "서비스 도메인 이름 (12/1 결정, 인프라 3.4)"
  type        = string
  default     = "carenote-ai.cloud"
}

variable "github_org" {
  description = "GitHub 조직 이름 (OIDC 신뢰 조건에 사용)"
  type        = string
  default     = "carenote-ai"
}

variable "github_repo" {
  description = "GitHub 저장소 이름 (OIDC 신뢰 조건에 사용)"
  type        = string
  default     = "ai-care-service"
}

# 저장소가 불변 subject(use_immutable_subject)를 써서 OIDC 토큰 sub 에 숫자 ID가 붙습니다.
# 예: repo:carenote-ai@361426681/ai-care-service@1472749715:ref:refs/heads/main
# 확인: gh api repos/carenote-ai/ai-care-service/actions/oidc/customization/sub (sub_claim_prefix)
variable "github_org_id" {
  description = "GitHub 조직 숫자 ID (OIDC sub)"
  type        = string
  default     = "361426681"
}

variable "github_repo_id" {
  description = "GitHub 저장소 숫자 ID (OIDC sub)"
  type        = string
  default     = "1472749715"
}

variable "azs" {
  description = "사용할 가용 영역 목록 (2개 이상, 서브넷을 이 영역들에 나눕니다)"
  type        = list(string)
  default     = ["ap-northeast-2a", "ap-northeast-2c"]
}

variable "app_az" {
  description = "앱 노드(EKS 노드, EBS 볼륨, EIP)를 고정할 가용 영역. azs 안에 있어야 함"
  type        = string
  default     = "ap-northeast-2a"

  validation {
    condition     = contains(var.azs, var.app_az)
    error_message = "app_az는 azs 목록 안에 있어야 합니다."
  }
}

variable "vpc_cidr" {
  description = "VPC CIDR 블록"
  type        = string
  default     = "10.0.0.0/16"
}

variable "db_instance_class" {
  description = "RDS 인스턴스 클래스 (인프라 3.7, 다중 AZ 기준 소형)"
  type        = string
  default     = "db.t4g.micro"
}

variable "pdf_original_prefix" {
  description = "업로드 PDF 원본·추출 텍스트 객체 키 접두사(이전 버전 1일 보관 규칙에 씀). packages/shared/src/documents/storage.ts 의 documents/{id}/original.pdf·text.txt"
  type        = string
  default     = "documents/"
}

variable "ops_alert_emails" {
  description = "운영 알림 메일 수신자(운영팀만). 개인 메일이라 코드에 적지 않고 커밋하지 않는 ops.auto.tfvars에 둡니다(빠지면 apply가 구독을 지움). 구독 확인 메일을 눌러야 받습니다."
  type        = list(string)
  default     = []
}
