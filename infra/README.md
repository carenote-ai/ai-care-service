# 인프라

AI 돌봄 서비스를 AWS EKS에서 운영하는 코드입니다. AWS 리소스는 Terraform으로 만들고, 클러스터 안의 앱은 ArgoCD가 배포 저장소를 읽어 맞춥니다.

| 저장소 | 내용 |
|---|---|
| ai-care-service (이 저장소) | Dockerfile, Terraform, CI/CD(GitHub Actions), 로컬 개발 환경, 스펙 |
| [ai-care-deploy](https://github.com/carenote-ai/ai-care-deploy) | Kubernetes 매니페스트, Helm 값, 모니터링·알림 설정. ArgoCD가 읽음 |

- 대시보드: [ai-care-ops (공개)](https://grafana.carenote-ai.cloud/public-dashboards/2ce6ab4143ff4f9482d9015bbeaf090a)
- 보고서: [운영 및 장애 대응 보고서](../docs/04-infra/운영_장애대응_보고서.md)
- 설계와 선택 근거: [인프라_구성.md](../docs/04-infra/인프라_구성.md), 도식: [diagrams](../docs/04-infra/diagrams/)

## 무엇이 어디에 있나

| 찾는 것 | 위치 |
|---|---|
| Docker 이미지 | 서비스 폴더마다 있는 `Dockerfile` |
| AWS 리소스 | `terraform/` |
| CI/CD | `../.github/workflows/`, `scripts/` |
| Kubernetes 앱 | ai-care-deploy `apps/`, `manifests/`, `charts-values/` |
| 대시보드·알림 규칙 | ai-care-deploy `manifests/monitoring-base/`, `charts-values/kube-prometheus-stack/` |
| 알림을 받았을 때 할 일 | [알림_대응_안내.md](../docs/04-infra/알림_대응_안내.md) |
| 로컬 개발 환경 | [local/README.md](local/README.md) |
| LLM 비교 평가 | [llm-eval/README.md](llm-eval/README.md) |
| 철거 뒤 다시 만들기 | [REBUILD.md](REBUILD.md), 기록 사본 [backup/](backup/README.md) |
| 모듈별 스펙 | [SPEC.md](SPEC.md)와 `SPEC-*.md` |

## Terraform

수명이 다른 리소스를 나눠 관리합니다. 비용을 줄이려고 일회용 묶음은 밤에 지우고 아침에 다시 만듭니다.

| 폴더 | 만드는 것 | 수명 |
|---|---|---|
| `terraform/bootstrap` | Terraform state를 담는 S3 버킷과 KMS 키 | 계정에 한 번 |
| `terraform/persistent` | VPC, RDS, S3, SQS, ECR, IAM, Secrets Manager, Route 53, 경보 | 계속 유지 |
| `terraform/ephemeral` | EKS와 노드, NAT Gateway, ElastiCache, ArgoCD | 매일 삭제·원복 |

`persistent`와 `ephemeral`은 폴더 안에서 AWS 계정 없이 검사할 수 있습니다.

```bash
terraform init -backend=false
terraform fmt -check -recursive
terraform validate
terraform test
```

새 계정에서 처음 만드는 순서는 [terraform/bootstrap/README.md](terraform/bootstrap/README.md)에 있습니다.

## 배포

1. main에 병합하면 `build`가 바뀐 서비스의 이미지를 ECR에 올립니다.
2. 같은 워크플로가 ai-care-deploy의 이미지 태그를 바꿔 커밋합니다.
3. ArgoCD가 커밋을 읽어 클러스터에 반영합니다. 병합부터 반영까지 약 4분입니다(12/15 측정).

되돌릴 때는 ai-care-deploy의 태그 커밋을 `git revert`합니다. 명령과 시연 결과는 [보고서 2장](../docs/04-infra/운영_장애대응_보고서.md)에 있습니다.

## GitHub Actions 워크플로

| 워크플로 | 하는 일 | 실행 |
|---|---|---|
| `test` | lint, 타입 검사, 테스트, 빌드 | PR |
| `security-scan` | 설정 오류(Trivy)와 의존성 취약점(pnpm audit) 검사 | PR |
| `build` | 이미지 빌드, ECR push, 배포 태그 갱신 | main 병합 |
| `apk` | Android 앱 빌드·업로드 | main에서 앱 버전이 바뀔 때, PR |
| `infra-up`, `infra-down` | 일회용 묶음 만들기, 지우기 | 예약, 수동 |
| `infra-skip`, `infra-notice` | 그날 예약 삭제 건너뛰기, 삭제 전 알림 | 수동, 예약 |
| `infra-gpu-up`, `infra-gpu-down` | vLLM용 GPU 노드 켜기, 끄기 | 수동 |
| `infra-media-up`, `infra-media-down` | 실시간 영상(LiveKit) 노드 켜기, 끄기 | 수동 |

예약 실행은 EventBridge Scheduler가 부릅니다.

## 규칙

- 비밀값, Terraform state, 계정 ID를 커밋하지 않습니다. 비밀값은 Secrets Manager에 두고 External Secrets Operator가 클러스터로 가져옵니다.
- 클러스터를 `kubectl`로 직접 고치지 않습니다. ArgoCD가 Git 상태로 되돌립니다.
- `terraform apply` 전에 plan에서 삭제·교체가 있는지 확인합니다.
