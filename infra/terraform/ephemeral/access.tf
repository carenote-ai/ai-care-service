# 클러스터 관리자 접근 (인프라 3.19). 인프라 IAM 사용자와 GitHub Terraform 역할 두 주체만 둡니다.
# 클러스터를 만든 주체를 자동으로 관리자로 넣는 기능은 끕니다(eks.tf). 로컬(stu01)과 CI(역할) 중
# 누가 만드느냐에 따라 접근 목록이 달라지지 않게 하기 위해서입니다.
# 팀원 권한(풀스택 app 편집, 보안 읽기)은 별도 승인 뒤 추가합니다.
locals {
  cluster_admins = {
    infra-user       = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:user/${var.admin_user_name}"
    github-terraform = local.p.github_terraform_role_arn
  }
}

data "aws_partition" "current" {}

resource "aws_eks_access_entry" "admin" {
  for_each = local.cluster_admins

  cluster_name  = module.eks.cluster_name
  principal_arn = each.value
}

resource "aws_eks_access_policy_association" "admin" {
  for_each = local.cluster_admins

  cluster_name  = module.eks.cluster_name
  principal_arn = aws_eks_access_entry.admin[each.key].principal_arn
  policy_arn    = "arn:${data.aws_partition.current.partition}:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }
}
