# 우리가 빌드해 올리는 이미지 저장소 5개 (인프라 3.12). ml 은 MLflow 서버·학습·섀도 Job 공용 Python 이미지(12/16, SPEC-ml-filter). mock-119는 명세에서 빠져 12/4 삭제(풀스택 답변 3).
# litellm 저장소는 deploy 가 아래 pull-through 캐시로 옮겨 12/11 뺐습니다.
# 태그는 덮어쓸 수 없고(IMMUTABLE), 푸시할 때 취약점 스캔을 돌립니다.
resource "aws_ecr_repository" "this" {
  for_each = toset(["fe", "api", "worker", "dlq-handler", "ml"])

  name                 = "ai-care/${each.key}"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

# 수명 주기 규칙
# 1) 태그 없는 이미지는 1일 뒤 삭제
# 2) 나머지는 최근 20개만 유지
resource "aws_ecr_lifecycle_policy" "this" {
  for_each = aws_ecr_repository.this

  repository = each.value.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "태그 없는 이미지 1일 뒤 삭제"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "최근 20개만 유지"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 20
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}

# ---- 외부 이미지 pull-through 캐시 (12/11) ----
# 노드가 <prefix>/<원본 경로> 를 받으면 ECR 이 캐시에 없을 때 원본에서 가져와 저장하고, 있으면 캐시를 줍니다.
# 사람이 이미지를 복사·태그할 필요가 없고 다른 계정에서도 이 코드로 재현됩니다. 원본이 잠시 안 돼도 캐시된 이미지는 받습니다.
# 원본 자격 증명(사람이 값 입력): 이름은 ecr-pullthroughcache/ 로 시작, 암호화는 AWS 관리형 키만 됨(ECR 제약)
#   Docker Hub: 사용자 이름 + Public Repo Read-only 액세스 토큰, ghcr: GitHub 사용자 이름 + classic PAT(read:packages)
#   값 형식: {"username": "...", "accessToken": "..."}
locals {
  ecr_cache = {
    docker-hub = { upstream = "registry-1.docker.io", repos = ["vllm/vllm-openai"] }
    ghcr       = { upstream = "ghcr.io", repos = ["berriai/litellm-non_root"] }
  }
  ecr_cache_repos = merge([for prefix, c in local.ecr_cache : { for r in c.repos : "${prefix}/${r}" => prefix }]...)
}

# trivy:ignore:AWS-0098
resource "aws_secretsmanager_secret" "ecr_cache" {
  for_each = local.ecr_cache

  name                    = "ecr-pullthroughcache/${each.key}"
  recovery_window_in_days = 7
}

resource "aws_ecr_pull_through_cache_rule" "this" {
  for_each = local.ecr_cache

  ecr_repository_prefix = each.key
  upstream_registry_url = each.value.upstream
  credential_arn        = aws_secretsmanager_secret.ecr_cache[each.key].arn
}

# 캐시 저장소를 미리 만들어 둡니다. 그러면 노드에 저장소 만들기 권한(ecr:CreateRepository)이 필요 없고,
# 원본에서 가져오기 권한(ecr:BatchImportUpstreamImage)은 아래 저장소 정책으로 노드 역할에만 줍니다(노드 역할·CI 역할 변경 없음).
# 원본 태그가 바뀌면 캐시가 따라가야 해서 MUTABLE 입니다(AWS 권장). deploy 는 digest 로 고정해 받습니다.
# trivy:ignore:AWS-0031
resource "aws_ecr_repository" "cache" {
  for_each = local.ecr_cache_repos

  name                 = each.key
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  depends_on = [aws_ecr_pull_through_cache_rule.this]
}

data "aws_iam_policy_document" "ecr_cache" {
  statement {
    sid     = "NodesImportUpstream"
    actions = ["ecr:BatchImportUpstreamImage"]

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    # tf-ephemeral 노드 그룹 역할(app·gpu·media). 매일 새로 만들어져 이름 뒤가 바뀌므로 패턴으로 지정
    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = ["arn:${local.partition}:iam::${local.account_id}:role/*-eks-node-group-*"]
    }
  }
}

resource "aws_ecr_repository_policy" "cache" {
  for_each = aws_ecr_repository.cache

  repository = each.value.name
  policy     = data.aws_iam_policy_document.ecr_cache.json
}

# 캐시는 지워져도 다음에 받을 때 원본에서 다시 가져오므로 30일 지난 것은 지웁니다
resource "aws_ecr_lifecycle_policy" "cache" {
  for_each = aws_ecr_repository.cache

  repository = each.value.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "캐시 30일 뒤 삭제(다시 받으면 원본에서 가져옴)"
      selection = {
        tagStatus   = "any"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 30
      }
      action = { type = "expire" }
    }]
  })
}

# 보안팀 sec02 이미지 스캔용 읽기 권한(12/18 결정). 배포된 앱 이미지 4개를 Trivy 로 받아 스캔함
# sec 그룹(콘솔 관리)은 건드리지 않고 sec02 사용자에만 붙임
# GetAuthorizationToken 은 저장소로 제한할 수 없는 계정 단위 권한. 실제 읽기는 아래 저장소 4개 권한이 정함
# 폐기 요청이 오면 이 블록을 지움
locals {
  sec02_ecr_repos = ["fe", "api", "worker", "dlq-handler"]
}

data "aws_iam_policy_document" "sec02_ecr_read" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "PullAppImages"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:DescribeImages"]
    resources = [for r in local.sec02_ecr_repos : aws_ecr_repository.this[r].arn]
  }
}

resource "aws_iam_user_policy" "sec02_ecr_read" {
  name   = "ai-care-sec02-ecr-read"
  user   = "sec02"
  policy = data.aws_iam_policy_document.sec02_ecr_read.json
}
