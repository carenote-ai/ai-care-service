# 컨테이너 이미지 저장소 6개 (인프라 3.12). mock-119는 명세에서 빠져 12/4 삭제(풀스택 답변 3).
# litellm: 외부(ghcr) 이미지를 한 번 복사해 둠. 아침 원복이 외부 저장소에 묶이지 않고, 레이어는 S3 게이트웨이 엔드포인트로 받음(SPEC-llm, 12/9)
# 태그는 덮어쓸 수 없고(IMMUTABLE), 푸시할 때 취약점 스캔을 돌립니다.
resource "aws_ecr_repository" "this" {
  for_each = toset(["fe", "api", "worker", "dlq-handler", "vllm", "litellm"])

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
