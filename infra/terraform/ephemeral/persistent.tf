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

# public 서브넷 정보(AZ 포함)를 읽어 AZ별로 찾을 수 있게 합니다.
data "aws_subnet" "public" {
  for_each = toset(local.p.public_subnet_ids)
  id       = each.value
}

locals {
  # AZ마다 public 서브넷이 하나여야 합니다. 같은 AZ에 둘이면 키가 겹쳐 plan에서 실패합니다.
  public_subnet_id_by_az = { for s in data.aws_subnet.public : s.availability_zone => s.id }
}
