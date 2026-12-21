# 인프라 작업 지도 (Capability Map)

- 근거: `../docs/04-infra/인프라_구성.md` v0.7, `../docs/02-requirements/상세_기능_명세서/` v0.7
- 범위(12/1 결정): 코드 작성 + 로컬 검증까지. `terraform apply`, AWS 계정 변경, 도메인 구입은 건마다 별도 승인
- 모듈별 스펙은 이 폴더의 `SPEC-<모듈 id>.md`에 둡니다. 이 표가 스펙 목록의 기준입니다.

| 모듈 id | 하는 일 | 저장소·위치 | 의존 |
|---|---|---|---|
| `local-dev` | 개발용 의존 서비스 docker compose(PostgreSQL, Valkey, SQS 대체, S3 대체, Mailpit, LiveKit 개발 모드), `.env.example`, 동작 확인 스크립트 | ai-care-service `infra/local` | 없음 |
| `tf-persistent` | 영구 묶음: state 버킷, VPC, S3 3개, ECR, SQS 4개, KMS, Secrets Manager 보관함, Route 53, ACM, RDS(다중 AZ), Prometheus EBS, IAM(Pod Identity·GitHub OIDC) | ai-care-service `infra/terraform/persistent` | 없음 |
| `tf-ephemeral` | 일회용 묶음: EKS, 노드 그룹 3개, NAT, Pod Identity 연결, 애드온, ArgoCD·루트 앱 | ai-care-service `infra/terraform/ephemeral` | `tf-persistent` |
| `gitops` | ArgoCD App of Apps, 플랫폼 도구, 모니터링 스택, 우리 앱 Kustomize(base, `eks`·`kind` overlay), kind 클러스터 정의 | ai-care-deploy | `tf-ephemeral` (kind로 먼저 시험) |
| `ci` | GitHub Actions: PR 검사, 빌드·ECR 푸시·태그 갱신, 매일 원복·삭제와 Discord 안내 | ai-care-service `.github/workflows`, `infra/scripts` | `tf-persistent`, `gitops` |
| `observability` | Alertmanager·Grafana 알림 규칙 12개, 대시보드 | ai-care-deploy | `gitops` |
| `livekit` | 실시간 영상 서버(LiveKit 1대, 시그널링 ALB, 미디어 직접 접속) | ai-care-deploy, `infra/terraform/ephemeral/nodes.tf` | `gitops` |

만드는 순서: `local-dev` ∥ `tf-persistent` → `tf-ephemeral` → `gitops` → `ci` → `observability`

- kind 클러스터 정의는 매니페스트를 시험할 때 필요하므로 `gitops`에 둡니다(처음 제안에서는 `local-dev`에 있었음).
