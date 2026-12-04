# 영구 묶음(tf-persistent)의 출력값을 읽습니다. 값은 영구 묶음 state에서 가져옵니다.
data "terraform_remote_state" "persistent" {
  backend = "s3"

  config = {
    bucket = "ai-care-tfstate-${data.aws_caller_identity.current.account_id}"
    key    = "persistent/terraform.tfstate"
    region = var.region
  }
}

locals {
  p = data.terraform_remote_state.persistent.outputs
}

# public 서브넷 정보(AZ 포함)를 읽어 app AZ에 있는 서브넷을 고릅니다.
data "aws_subnet" "public" {
  for_each = toset(local.p.public_subnet_ids)
  id       = each.value
}

locals {
  # app AZ의 public 서브넷은 하나여야 합니다. 0개나 2개면 one()이 plan에서 실패합니다.
  app_public_subnet_id = one([
    for s in data.aws_subnet.public : s.id if s.availability_zone == local.p.app_az
  ])
}
