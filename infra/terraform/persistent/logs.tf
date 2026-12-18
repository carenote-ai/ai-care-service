# EKS 제어부 로그 그룹(보안 #900 F7). 클러스터는 밤마다 지웠다 다시 만들어서(tf-ephemeral)
# 로그 그룹을 클러스터와 함께 두면 기록이 매일 사라짐. 그래서 이 묶음에 두고, 켜는 것(로그 종류)은 ephemeral eks.tf 가 함
# 이름은 EKS 가 정함(/aws/eks/<클러스터>/cluster). 없으면 EKS 가 보관 기한 없이 직접 만들므로 클러스터보다 먼저 있어야 함
resource "aws_cloudwatch_log_group" "eks_cluster" {
  name              = "/aws/eks/ai-care/cluster"
  retention_in_days = 7
}
