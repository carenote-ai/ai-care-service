# 철거 뒤 다시 만들기

AWS 자원을 모두 지운 뒤 같은 구성을 다시 만들 때 필요한 정보입니다. 기준일은 2026-12-29입니다. 저장소에 없던 기록의 사본은 [`backup/`](backup/)에 있습니다.

## 순서

1. `terraform/bootstrap/README.md`의 "새 계정에서 재현하기"를 따릅니다(콘솔 작업, state 버킷, `persistent`, 도메인 네임서버).
2. `persistent` apply 때 운영 메일 수신자를 커밋하지 않는 `ops.auto.tfvars`(`ops_alert_emails`)에 넣습니다. 빠지면 메일 구독이 만들어지지 않습니다.
3. Secrets Manager 보관함에 값을 넣습니다. 이름과 용도는 `terraform/persistent/secrets.tf`에 있고, 외부 이미지를 받는 자격 증명은 아래 "이미지 원본 자격 증명"에 있습니다. `ai-care/litellm/worker-key`는 LiteLLM이 뜬 뒤에 넣습니다(9번).
4. 아래 "바꿀 값"을 고칩니다. 1번의 `persistent` apply에 필요한 값(도메인, GitHub 저장소, IAM 사용자)은 apply 전에 고칩니다.
5. GitHub Variables와 Secrets를 넣습니다.
6. `build` 워크플로로 이미지를 ECR에 올립니다.
7. `infra-up`을 실행합니다. DB 계정과 구조는 `db-init`과 마이그레이션 Job이 만듭니다.
8. 시연 계정은 `backend/api/src/seed/README.md`의 `seed-demo`로 넣습니다.
9. LiteLLM 워커 키를 발급해 넣습니다. 아래 "LiteLLM 워커 키"를 따릅니다.
10. 낙상 모델을 등록하고 올립니다. 아래 "낙상 모델"을 따릅니다. 하지 않아도 낙상 감지와 알림은 동작합니다.
11. vLLM을 쓰려면 GPU 할당량을 확인하고 `infra-gpu-up`을 실행합니다. 아래 "GPU 할당량"을 봅니다.

## 바꿀 값 (`ai-care-deploy`)

| 값 | 위치 |
|---|---|
| RDS 주소 | `charts-values/kube-prometheus-stack/values.yaml`(2곳), `manifests/db-init/job.yaml`, `manifests/{api,litellm,ml-shadow,mlflow}/base/external-secrets.yaml` |
| ECR 계정 ID | `manifests/{api,dlq-handler,fe,litellm,ml-shadow,mlflow,vllm,worker-emergency,worker-regular}/base/kustomization.yaml` |
| Prometheus EBS 볼륨 ID | `manifests/monitoring-base/prometheus-pv.yaml` (`persistent` 출력 `prometheus_ebs_volume_id`) |
| VPC ID | `charts-values/aws-load-balancer-controller/values.yaml`의 `vpcId` (`persistent` 출력 `vpc_id`) |
| Route 53 호스팅 영역 ID | `charts-values/external-dns/values.yaml`의 `--zone-id-filter` (`persistent` 출력 `route53_zone_id`) |

같은 계정에서 다시 만들면 ECR 계정 ID는 그대로입니다. SQS·Redis 주소와 버킷 이름은 Terraform이 넣으므로 고치지 않습니다.

### 도메인을 바꿀 때

지금 값은 `carenote-ai.cloud`이고 `admin`, `grafana`, `argocd`, `media` 하위 도메인을 함께 씁니다.

| 저장소 | 위치 |
|---|---|
| `ai-care-service` | `infra/terraform/persistent/variables.tf`의 `domain_name`, `infra/terraform/ephemeral/argocd.tf`의 `host` |
| `ai-care-service` | `apps/nginx/fe.conf.template`의 `server_name`(2곳), `.github/workflows/apk.yml`의 `CARE_APP_REMOTE_URL`, `.github/workflows/infra-media-up.yml`의 확인 주소 |
| `ai-care-deploy` | Ingress: `manifests/{api,fe,livekit}/base/ingress.yaml`, `manifests/argocd-ingress/ingress.yaml`, `charts-values/kube-prometheus-stack/values.yaml`(Grafana) |
| `ai-care-deploy` | 환경변수: `manifests/api/base/deployment.yaml`, `manifests/dlq-handler/base/dlq-handler.yaml`, `manifests/worker-emergency/base/worker-emergency.yaml`, `manifests/worker-regular/base/worker-regular.yaml`(보고서 메일의 보내는 주소 포함) |
| `ai-care-deploy` | `charts-values/external-dns/values.yaml`의 `domainFilters` |

`ai-care-service`의 시험 파일(`argocd.tftest.hcl`, `apps/nginx/test.sh` 등)에도 도메인이 있어 함께 고칩니다. 빠진 곳은 두 저장소에서 `git grep "carenote-ai\.cloud"`로 찾습니다.

### GitHub 조직이나 저장소를 바꿀 때

| 저장소 | 위치 |
|---|---|
| `ai-care-service` | `infra/terraform/persistent/variables.tf`의 `github_org`, `github_repo`, `github_org_id`, `github_repo_id`(AWS 역할의 OIDC 신뢰 조건) |
| `ai-care-service` | `infra/terraform/ephemeral/argocd.tf`의 `repo_url`, `infra/scripts/argocd-repo-secret.sh`의 `REPO_URL`, `infra/terraform/persistent/lambda/infra_dispatch.py`의 `REPO` 기본값 |
| `ai-care-deploy` | `apps/` 아래 ArgoCD Application 27개의 `repoURL` |

GitHub App 두 개(이미지 태그를 고치는 App, ArgoCD가 저장소를 읽는 App)도 새 조직에서 다시 만듭니다. ArgoCD용은 [`GitHub_App_ArgoCD_설정_가이드.md`](../docs/04-infra/GitHub_App_ArgoCD_설정_가이드.md)를 따릅니다.

### IAM 사용자 이름

아래 코드는 콘솔에서 만든 IAM 사용자를 이름으로 가리킵니다. 새 계정에 같은 이름의 사용자가 없으면 apply가 실패할 수 있으므로, 이름을 바꾸거나 블록을 지웁니다.

| 사용자 | 위치 | 할 일 |
|---|---|---|
| `stu01` | `infra/terraform/ephemeral/variables.tf`의 `admin_user_name` | 클러스터 관리자로 쓸 새 사용자 이름으로 바꿈 |
| `sec01`, `sec02` | `infra/terraform/persistent/secrets.tf`의 `sec_test_litellm_key`, `infra/terraform/ephemeral/access.tf`의 `sec_llm_test` | 보안팀 시험용이라 필요 없으면 지움. `ai-care-deploy`의 `manifests/litellm/base/sec-test-rbac.yaml`과 그 폴더 `kustomization.yaml`의 한 줄도 함께 지움 |
| `sec02` | `infra/terraform/persistent/ecr.tf`의 `sec02_ecr_read` | 이미지 스캔용이라 필요 없으면 지움 |

## 이미지 원본 자격 증명

vLLM과 LiteLLM 이미지는 ECR pull-through 캐시로 받습니다. `persistent`가 보관함을 만들지만 값은 넣지 않으므로, 노드가 이미지를 받기 전에 손으로 넣습니다. 형식은 `terraform/persistent/ecr.tf`의 주석에 있습니다.

| 보관함 | 넣을 자격 증명 |
|---|---|
| `ecr-pullthroughcache/docker-hub` | Docker Hub 사용자 이름과 공개 저장소 읽기 전용 액세스 토큰(vLLM) |
| `ecr-pullthroughcache/ghcr` | GitHub 사용자 이름과 `read:packages` 권한의 classic PAT(LiteLLM) |

## LiteLLM 워커 키

`ai-care/litellm/worker-key`는 LiteLLM이 발급하는 가상 키라 미리 만들 수 없습니다. LiteLLM이 뜬 뒤 마스터 키로 발급해 보관함에 넣습니다. 허용할 모델은 [`SPEC-llm.md`](SPEC-llm.md)의 "워커용 가상 키"에 있습니다. `api`와 `worker-regular`가 이 키를 `LLM_API_KEY`로 쓰므로, 값이 동기화된 뒤 두 앱을 다시 띄웁니다. 그 전까지 챗봇 답변처럼 LLM을 쓰는 기능은 동작하지 않습니다.

## 낙상 모델

섀도 낙상 모델 `fall-filter` v1은 저장소와 이미지에 없습니다. 점수를 기록하는 데만 쓰고 경보와 119에는 쓰지 않습니다. 파일 보관 위치와 공개 제한은 [`ml/fall-pose-training/README.md`](../ml/fall-pose-training/README.md)에 있습니다.

1. 15fps FP32 ONNX 파일의 SHA-256이 `config/detection.yaml`의 `shadow.model_sha256`과 같은지 확인합니다. 다시 학습한 파일은 해시가 달라지므로 3번에서 바뀐 설정을 PR로 올립니다.
2. MLflow에 `ml/fall-pose-training/mlops/register_v1.py`로 등록합니다(`@champion`).
3. `ml/fall-pose-training/mlops/deploy_champion.py`로 APK 버킷의 `models/fall-shadow/`에 올립니다. 감지 앱은 여기서 모델을 받습니다.
4. 재학습 Job(`ml-train`)까지 쓰려면 `ml/fall-pose-training/mlops/upload_train_inputs.py`로 학습 가중치와 AI Hub 묶음도 올립니다.

실행 방법은 각 파일의 첫 주석에 있습니다.

## GPU 할당량

vLLM은 `g5.xlarge` 1대를 쓰므로 EC2 할당량 "Running On-Demand G and VT instances"가 4 vCPU 이상이어야 합니다. 새 계정은 이 값이 부족할 수 있으니 Service Quotas에서 먼저 확인하고 늘려 달라고 요청합니다. 가중치는 vLLM이 처음 뜰 때 Hugging Face에서 받아 `models` 버킷에 올리므로 따로 올리지 않습니다. GPU가 없으면 LiteLLM이 Bedrock Nova Lite로 넘깁니다.

## GitHub Actions 설정 (`ai-care-service`)

| 종류 | 이름 | 용도 |
|---|---|---|
| Variable | `TERRAFORM_ROLE_ARN` | `infra-*` 워크플로의 AWS 역할 |
| Variable | `ECR_PUSH_ROLE_ARN` | `build`가 이미지를 올리는 역할 |
| Variable | `APK_UPLOAD_ROLE_ARN`, `APK_BUCKET_NAME` | `apk`가 APK를 올리는 역할과 버킷 |
| Variable | `APP_DOWNLOAD_URL` | 담당자 앱을 받는 주소 |
| Variable | `INFRA_SCHEDULE_ENABLED` | `true`일 때만 예약 켜기·끄기 실행 |
| Secret | `DEPLOY_APP_ID`, `DEPLOY_APP_PRIVATE_KEY` | `ai-care-deploy` 이미지 태그를 고치는 GitHub App |
| Secret | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD` | APK 서명 |
| Secret | `CARE_APP_KEY_ALIAS`, `DETECT_APP_KEY_ALIAS` | 앱별 서명 키 별칭 |
| Secret | `CARE_APP_GOOGLE_SERVICES_JSON_BASE64` | FCM 설정 파일 |

GitHub Secrets의 값은 다시 볼 수 없습니다. 원본은 저장소 밖에 따로 보관합니다.

## Terraform에 없는 AWS 설정

| 항목 | 내용 |
|---|---|
| IAM 그룹 `stu` | `AdministratorAccess` |
| IAM 그룹 `fs` | `ViewOnlyAccess`, `SignInLocalDevelopmentAccess`, `ForceMFA` |
| IAM 그룹 `sec` | `ViewOnlyAccess`, `SecurityAudit`, `SignInLocalDevelopmentAccess`, `ForceMFA` |
| AWS 예산 3개 | [`backup/aws-budgets.json`](backup/aws-budgets.json). 알림 메일은 다시 넣음 |
| SES | 샌드박스라 받는 사람 메일을 하나씩 인증 |

`ForceMFA` 정책은 `persistent/iam.tf`에 있습니다.
