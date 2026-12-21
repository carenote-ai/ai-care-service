# Spec: 서비스 배포 (ai-care-deploy 앱 매니페스트 + 태그 자동 갱신)

## 목표

ECR에 올라간 서비스 이미지(`fe`, `api`, `worker`, `dlq-handler`)를 ArgoCD로 EKS에 배포하고, `build.yml`이 빌드 뒤 `ai-care-deploy`의 이미지 태그를 바꿔 자동으로 다시 배포되게 합니다(SPEC-ci 2-2, 인프라 3.13·3.14).

- 마감: 12/10(목). 12/11 중간 발표에서 `https://carenote-ai.cloud`(care-app), `https://admin.carenote-ai.cloud`(admin-web), `/api`가 응답해야 합니다
- 이번 범위: 화면과 API가 뜨고, 긴급 워커·DLQ 처리기가 큐를 읽는 상태. 기능이 완성됐는지는 범위 밖입니다(앱이 아직 열지 않는 기능은 앱이 막음)

## 지금 상태 (12/8 확인, 일부 12/21 갱신)

| 항목 | 상태 |
|---|---|
| 이미지 | ECR 4개, 커밋 SHA 12자리 태그, 스캔 완료(FE 남은 nginx CVE 6건은 해당 없음, PR #348) |
| Pod Identity 연결 | `app` 네임스페이스 SA `api`, `worker-emergency`, `dlq-handler` 등 이미 있음(tf-ephemeral). SA 자체는 없음 |
| `ai-care-deploy` | `manifests/hello`만. `apps/services/hello.yaml`이 본보기(wave 4, 자동 동기화) |
| RDS | DB `aicare`, 마스터 `aicare_admin`(비밀은 RDS가 Secrets Manager에 관리). **앱 전용 DB 계정 없음** |
| Secrets Manager 값 | 12/21: 아래 환경변수 표의 보관함은 모두 값이 있음(`fcm/service-account`, `seed/accounts`, `pseudonym/hmac-key`, `livekit/api`, `litellm/worker-key` 포함). 값 자체는 저장소에 적지 않음 |
| 개인정보 암호화(KMS) | #358로 운영 KMS 연결. `FIELD_ENCRYPTION_KMS_KEY_ID`가 없으면 운영 API가 대상자 API를 열지 않음. 시작 때 "KMS 시작 점검 성공" 로그(12/21 api·worker 확인) |
| 정기 워커 | #357의 `WORKER_QUEUES`로 같은 `worker` 이미지를 긴급(`emergency`)·정기(`report`)로 나눠 배포. 정기 워커는 `worker-regular`(KEDA 1~3) |

## 배포 구성

`ai-care-deploy`에 서비스마다 `manifests/<서비스>/base`(Kustomize)와 `apps/services/<서비스>.yaml`(ArgoCD 앱)을 둡니다.

| 서비스 | 종류 | 포트·헬스 | 노출 | wave |
|---|---|---|---|---|
| `redis` | **12/15부터 ElastiCache Valkey 2노드(자동 장애 조치)**, 클러스터 밖(`ephemeral/elasticache.tf`). 그전: Deployment 1, PVC 없음(3.9) | 6379 (TLS) | VPC 안, EKS 노드만 | - |
| `fe` | Deployment 1 | 8080 `/healthz` | Ingress `carenote-ai.cloud`, `admin.carenote-ai.cloud` | 4 |
| `api` | Deployment 1 + 마이그레이션 PreSync Job | 3000 `/health` | Ingress 두 호스트의 `/api` | 4 |
| `worker-emergency` | Deployment 1 (`worker` 이미지) | 3001 `/health` | 없음 | 4 |
| `dlq-handler` | Deployment 1 | 3002 `/health` | 없음 | 4 |

- **보안 설정(3.11 답변 11번):** 모든 Pod에 `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, capabilities 전부 제거, `seccompProfile: RuntimeDefault`, `/tmp` emptyDir
- **Ingress:** 기존 ALB 그룹(Grafana와 같은 ALB)에 붙입니다. ACM 인증서와 external-dns가 DNS를 만듭니다. `/api`는 API Service로, 나머지는 FE로
- **설정 파일:** `config/detection.yaml`은 이미지 안의 것을 씁니다(`DETECTION_CONFIG_PATH`). ConfigMap으로 바꾸는 것은 값을 운영에서 따로 바꿀 일이 생기면
- **마이그레이션:** api 이미지로 `node dist/db/migrate.js up`을 ArgoCD PreSync Job으로 실행(12/4 답변 5). 이미 적용된 것은 건너뜀. **시드는 자동으로 돌리지 않습니다**
- **이미지 태그:** 각 `kustomization.yaml`의 `images:`. `build.yml`이 바꿉니다

## 환경변수와 시크릿

ExternalSecret(`ClusterSecretStore` 기존)으로 Secrets Manager 값을 Secret으로 만들고 `envFrom`으로 넣습니다.

| 환경변수 | 서비스 | 값 출처 |
|---|---|---|
| `DB_URL` | api, worker, dlq-handler, 마이그레이션 Job | `ai-care/api/db`(`app` 계정 비밀번호) → ExternalSecret 템플릿으로 `postgres://app:<비밀번호>@<RDS>:5432/aicare` (결정 1) |
| `REDIS_URL` | api, worker | 12/15부터 `rediss://:$(REDIS_PASSWORD)@$(REDIS_HOST):6379`. `REDIS_PASSWORD`는 `redis-auth`(`ai-care/redis/password`), `REDIS_HOST`는 ConfigMap `aws-endpoints`(ElastiCache primary 주소). 그전: `redis://:<비밀번호>@redis:6379` |
| `AUTH_JWT_SECRET` | api, worker | `ai-care/api/jwt-key` |
| `SQS_EMERGENCY_QUEUE_URL`, `SQS_EMERGENCY_DLQ_URL`, `SQS_REPORT_QUEUE_URL` | 각자 | ConfigMap `aws-endpoints`(결정 3) |
| `S3_BUCKET` | api, worker-regular | ConfigMap `aws-endpoints`. worker-emergency에는 넣지 않음(워커는 `envFrom`이 아니라 키를 골라 `configMapKeyRef`로 읽음) |
| `AWS_REGION`, `NODE_ENV=production`, `LOG_LEVEL=info`, 포트 | 전부 | 매니페스트에 직접 |
| `WEB_ORIGINS` | api | `https://carenote-ai.cloud,https://admin.carenote-ai.cloud` |
| `APK_BUCKET_HOST` | fe | ConfigMap `aws-endpoints`(`<버킷>.s3.ap-northeast-2.amazonaws.com`) |
| `FIELD_ENCRYPTION_KMS_KEY_ID` | api, worker-emergency, worker-regular, dlq-handler, seed-demo Job | 매니페스트에 직접 `alias/ai-care-service`(#358) |
| `WORKER_QUEUES` | worker-emergency, worker-regular | `emergency` / `report`(#357) |
| `PUSH_PROVIDER=fcm`, `GOOGLE_APPLICATION_CREDENTIALS=/etc/fcm/service-account.json` | worker-emergency, api | Secret `fcm-sa`(`ai-care/fcm/service-account`, worker-emergency 앱 소유)를 파일로 마운트. api는 `optional: true`(끊긴 감지 폰 `CHECK_STATE`, #1004, deploy #76) |
| `LIVEKIT_URL`, `LIVEKIT_PUBLIC_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | api, worker-emergency | 주소는 매니페스트(`ws://livekit.media.svc.cluster.local:7880`, `wss://media.carenote-ai.cloud`), 키는 `livekit-api`(`ai-care/livekit/api`). SPEC-livekit, deploy #75 |
| `LLM_PROVIDER=litellm`, `LLM_BASE_URL`, `LLM_MODEL=report`, `LLM_API_KEY` | worker-regular, api | 키는 `ai-care/litellm/worker-key`. ExternalSecret 이름은 앱마다 따로(`litellm-worker`, `litellm-api`. 같은 Secret을 두 ExternalSecret이 소유하면 충돌). api는 보고서 질문 챗봇(#167, deploy #77) |
| `EMBEDDING_PROVIDER=litellm`, `EMBEDDING_MODEL=embedding`, `PSEUDONYM_HMAC_KEY` | worker-regular, api | 가명 키는 `ai-care/pseudonym/hmac-key`(`pseudonym-hmac`, `pseudonym-hmac-api`). 색인과 질문이 같은 값이어야 함 |
| `OPS_ALERT_PROVIDER=discord`, `DISCORD_OPS_WEBHOOK_URL`, `MOCK_119_PROVIDER=discord`, `DISCORD_119_WEBHOOK_URL` | api, worker, dlq-handler | 운영 알림·모의 119 Discord 웹훅(보관함, 값은 저장소에 없음) |
| `MOCK_FALL_ENABLED="true"` | api | 관리자 모의 낙상. 프로젝트 종료 때 삭제(#526) |

- AWS 자격 증명은 넣지 않습니다(Pod Identity). `S3_ENDPOINT`·`SQS_ENDPOINT`도 넣지 않습니다(실제 AWS)
- Secrets Manager 값은 사용자가 CLI로 넣습니다(값이 state·저장소에 남지 않게). 넣을 명령은 작업할 때 한 줄씩 안내합니다

## 태그 자동 갱신 (`build.yml`)

빌드가 끝나면 job 하나가:
1. `actions/create-github-app-token`으로 `ai-care-deploy` 토큰(1시간) 발급(`DEPLOY_APP_ID`, `DEPLOY_APP_PRIVATE_KEY`, 12/4 등록)
2. 빌드한 서비스마다 `infra/scripts/set-image-tag.sh`로 `newTag` 변경. 서비스마다 ArgoCD 앱이 따로라(`api`, `worker-emergency`, `dlq-handler`) 한 서비스 태그가 바뀌어도 다른 앱은 다시 동기화되지 않음. `worker` 이미지는 `worker-emergency` 매니페스트에 반영
3. 커밋 메시지에 원본 커밋·실행 링크, `main`에 바로 push. 앞질러지면 `pull --rebase` 후 3회까지 재시도

## 작업 순서

1. 이 스펙 승인
2. `ai-care-service` PR: 보관함 `ai-care/api/db`(persistent), ConfigMap `aws-endpoints`(ephemeral). 사용자: apply, Secrets Manager 값 넣기(`api/db`, `api/jwt-key`, `redis/password`)
3. `ai-care-deploy` PR: `db-init`에 `app` 계정 추가
4. `ai-care-deploy` PR: redis → fe → api(+마이그레이션) → worker-emergency·dlq-handler. 태그는 현재 ECR 최신(`5785c2e1985f`, FE는 `44e2fd6c11aa`)
5. `ai-care-service` PR: `build.yml` 태그 갱신 job
6. 시험

## 시험

| 대상 | 방법 |
|---|---|
| 매니페스트 | `kubectl kustomize`·`kubectl apply --dry-run=server`, kind에서 먼저 띄우기(가능한 서비스) |
| 배포 | ArgoCD 앱 전부 Synced/Healthy, 두 호스트 HTTPS 200, `/api/v1/...` 하나 200 |
| 마이그레이션 | PreSync Job 성공, 두 번째 동기화에서 "올릴 마이그레이션이 없습니다" |
| 태그 갱신 | 앱 코드 한 줄 바꾼 병합 → `ai-care-deploy`에 태그 커밋 → ArgoCD가 새 Pod로 교체 |
| 다음 날 원복 | `morning.sh` 20분 대기 안에 새 앱까지 Healthy |

## 경계

- 항상: 보안 설정(non-root·읽기 전용), 비밀값은 Secrets Manager → ExternalSecret만, 태그 불변
- 먼저 묻기: 마이그레이션 첫 실행(DB 스키마 변경), Ingress 공개
- 하지 않음: 시드 자동 실행, 앱 코드 수정(KMS 연결 등은 풀스택), 계정 ID를 저장소에 적기

## 완료 조건

- [x] 스펙 승인(12/8, 결정 1·3 추천안)
- [x] Secrets Manager 값·DB 계정 준비(사용자) (12/11: 아래 앱이 모두 Healthy, 마이그레이션 성공으로 확인)
- [x] 서비스 매니페스트 병합, ArgoCD 전부 Synced/Healthy, 두 호스트 HTTPS 응답 (12/11: 앱 23개 모두 `Synced/Healthy`, `carenote-ai.cloud`·`admin.carenote-ai.cloud` 200)
- [x] 마이그레이션 Job 성공 (12/11 아침 원복 뒤 k8s Job `api-migrate` succeeded 1)
- [x] `build.yml` 태그 갱신, 병합 한 번으로 새 Pod까지 확인 (PR #487 병합 → build run 48723484259의 GitHub Actions job `deploy`가 ai-care-deploy에 `deploy: fe, api, worker, dlq-handler → b65fe5f0e78a` 커밋 → api Pod 이미지 `ai-care/api:b65fe5f0e78a`)
- [x] 다음 날 아침 원복에 포함돼 정상 (12/11 08:30 예약 `infra-up` run 48672960252 성공 뒤 위 상태)

## 결정 (12/8)

1. **앱 DB 계정: `app` 하나(추천안 승인).** `db-init`이 `app` 역할을 만들고 `aicare` DB에 `CONNECT`, `public` 스키마에 `USAGE`·`CREATE`를 줍니다. 마이그레이션이 만든 표는 `app`이 소유합니다. api·worker·dlq-handler·마이그레이션 Job이 모두 이 계정을 씁니다. 마스터 계정은 앱에 쓰지 않습니다. 비밀번호는 새 보관함 `ai-care/api/db`(Terraform은 껍데기만, 값은 사용자가 CLI로, URL에 그대로 들어가도록 `openssl rand -hex 32`). 되돌리기: `REASSIGN OWNED BY app TO aicare_admin; DROP OWNED BY app; DROP ROLE app;`. 마이그레이션만 마스터로 돌리고 앱은 DML만 주는 분리는 12/10 이후
2. **정기 워커: 이번에는 `worker-emergency`만.** `S3_BUCKET` 없이 띄워 보고서 처리를 끕니다. 큐 선택 설정은 #357로 요청했고, 생기면 같은 이미지로 `worker-regular`를 더합니다. 그때까지 운영에서 보고서 생성은 동작하지 않습니다. → #357 병합 뒤 `WORKER_QUEUES=report`로 `worker-regular`(KEDA 1~3)를 배포해 보고서 생성이 동작함(12/21 기준)
3. **계정 ID가 들어간 값: ConfigMap `aws-endpoints`(추천안 승인).** tf-ephemeral이 아침마다 persistent output(`sqs_queue_urls`, `s3_buckets`, `apk_bucket_name`)을 읽어 `app` 네임스페이스에 만듭니다. 키는 환경변수 이름 그대로(`SQS_EMERGENCY_QUEUE_URL`, `SQS_EMERGENCY_DLQ_URL`, `SQS_REPORT_QUEUE_URL`, `S3_BUCKET`, `APK_BUCKET_HOST`). ArgoCD보다 먼저 만들어야 해서 `app` 네임스페이스도 Terraform이 만들고, ArgoCD `namespaces` 앱이 그대로 이어받습니다. 밤 삭제 때는 루트 앱 삭제로 네임스페이스가 먼저 지워지고 `terraform destroy`는 이미 없는 것으로 넘어갑니다. 같은 방식으로 `monitoring` 네임스페이스에도 `aws-endpoints`(`S3_OBS_BUCKET`)를 만들어 Loki 버킷 이름을 저장소에서 뺍니다. ACM 인증서 ARN은 LB Controller 자동 탐색(Ingress 호스트 이름으로 찾음)으로 바꿔 ai-care-deploy에도 계정 ID가 남지 않게 합니다(12/8)
