# Terraform 기본 규칙 세트(권장 프리셋)
plugin "terraform" {
  enabled = true
  preset  = "recommended"
}

# AWS 규칙 세트 (버전 고정)
plugin "aws" {
  enabled = true
  version = "0.50.0"
  source  = "github.com/terraform-linters/tflint-ruleset-aws"
}
