# 철거 뒤 다시 만들기

AWS 자원을 모두 지운 뒤 같은 구성을 다시 만들 때 필요한 정보입니다. 기준일은 2026-12-29입니다. 저장소에 없던 기록의 사본은 [`backup/`](backup/)에 있습니다.

## 순서

1. `terraform/bootstrap/README.md`의 "새 계정에서 재현하기"를 따릅니다(콘솔 작업, state 버킷, `persistent`, 도메인 네임서버).
2. `persistent` apply 때 운영 메일 수신자를 커밋하지 않는 `ops.auto.tfvars`(`ops_alert_emails`)에 넣습니다. 빠지면 메일 구독이 만들어지지 않습니다.
3. Secrets Manager 보관함에 값을 넣습니다. 이름과 용도는 `terraform/persistent/secrets.tf`에 있습니다.
4. 아래 "바꿀 값"을 고칩니다.
5. GitHub Variables와 Secrets를 넣습니다.
6. `build` 워크플로로 이미지를 ECR에 올리고, vLLM 가중치를 클러스터 안 Job으로 `models` 버킷에 올립니다.
7. `infra-up`을 실행합니다. DB 계정과 구조는 `db-init`과 마이그레이션 Job이 만듭니다.
8. 시연 계정은 `backend/api/src/seed/README.md`의 `seed-demo`로 넣습니다.

## 바꿀 값 (`ai-care-deploy`)

| 값 | 위치 |
|---|---|
| RDS 주소 | `charts-values/kube-prometheus-stack/values.yaml`(2곳), `manifests/db-init/job.yaml`, `manifests/{api,litellm,ml-shadow,mlflow}/base/external-secrets.yaml` |
| ECR 계정 ID | `manifests/{api,dlq-handler,fe,litellm,ml-shadow,mlflow,vllm,worker-emergency,worker-regular}/base/kustomization.yaml` |
| Prometheus EBS 볼륨 ID | `manifests/monitoring-base/prometheus-pv.yaml` (`persistent` 출력 `prometheus_ebs_volume_id`) |

같은 계정에서 다시 만들면 ECR 계정 ID는 그대로입니다. SQS·Redis 주소와 버킷 이름은 Terraform이 넣으므로 고치지 않습니다. GitHub 조직이나 저장소를 새로 만들면 `persistent/variables.tf`의 `github_org_id`, `github_repo_id`도 바꿉니다.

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
