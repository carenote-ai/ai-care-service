# Spec: 서비스 배포 (ai-care-deploy 앱 매니페스트 + 태그 자동 갱신)

## 목표

ECR에 올라간 서비스 이미지(`fe`, `api`, `worker`, `dlq-handler`)를 ArgoCD로 EKS에 배포하고, `build.yml`이 빌드 뒤 `ai-care-deploy`의 이미지 태그를 바꿔 자동으로 다시 배포되게 합니다(SPEC-ci 2-2, 인프라 3.13·3.14).

- 마감: 12/10(목). 12/11 중간 발표에서 `https://carenote-ai.cloud`(care-app), `https://admin.carenote-ai.cloud`(admin-web), `/api`가 응답해야 합니다
- 이번 범위: 화면과 API가 뜨고, 긴급 워커·DLQ 처리기가 큐를 읽는 상태. 기능이 완성됐는지는 범위 밖입니다(앱이 아직 열지 않는 기능은 앱이 막음)

## 지금 상태 (12/8 확인)

| 항목 | 상태 |
|---|---|
| 이미지 | ECR 4개, 커밋 SHA 12자리 태그, 스캔 완료(FE 남은 nginx CVE 6건은 해당 없음, PR #348) |
| Pod Identity 연결 | `app` 네임스페이스 SA `api`, `worker-emergency`, `dlq-handler` 등 이미 있음(tf-ephemeral). SA 자체는 없음 |
| `ai-care-deploy` | `manifests/hello`만. `apps/services/hello.yaml`이 본보기(wave 4, 자동 동기화) |
| RDS | DB `aicare`, 마스터 `aicare_admin`(비밀은 RDS가 Secrets Manager에 관리). **앱 전용 DB 계정 없음** |
| Secrets Manager 값 | `api/jwt-key`, `redis/password`, `fcm/service-account`, `seed/accounts`, `pseudonym/hmac-key` 등 **모두 비어 있음**(보관함만) |
| 개인정보 암호화(KMS) | 앱 코드에 운영 KMS 연결이 아직 없음. API가 운영(`NODE_ENV=production`)에서는 대상자 API를 열지 않음(`backend/api/src/main.ts`). 배포는 막지 않음 |
| 정기 워커 | 같은 `worker` 이미지가 `S3_BUCKET`이 있으면 보고서 큐도 읽음(`report-queue.ts`). 긴급 큐 처리는 끌 수 없어 긴급·정기를 배포로 나눌 수 없음(열린 질문 2) |

## 배포 구성

`ai-care-deploy`에 서비스마다 `manifests/<서비스>/base`(Kustomize)와 `apps/services/<서비스>.yaml`(ArgoCD 앱)을 둡니다.

| 서비스 | 종류 | 포트·헬스 | 노출 | wave |
|---|---|---|---|---|
| `redis` | Deployment 1, PVC 없음, `save ""`·`appendonly no`(3.9) | 6379 | 클러스터 안 | 3 |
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
| `DB_URL` | api, worker, dlq-handler | **열린 질문 1** |
| `REDIS_URL` | api, worker | `ai-care/redis/password` → `redis://:<비밀번호>@redis:6379` |
| `AUTH_JWT_SECRET` | api, worker | `ai-care/api/jwt-key` |
| `SQS_EMERGENCY_QUEUE_URL`, `SQS_EMERGENCY_DLQ_URL`, `SQS_REPORT_QUEUE_URL` | 각자 | 평문(큐 URL에 계정 ID가 들어가 저장소에 적지 않음 → **열린 질문 3**) |
| `S3_BUCKET` | api | 평문(버킷 이름에 계정 ID → 열린 질문 3). worker에는 넣지 않음(열린 질문 2) |
| `AWS_REGION`, `NODE_ENV=production`, `LOG_LEVEL=info`, 포트 | 전부 | 매니페스트에 직접 |
| `WEB_ORIGINS` | api | `https://carenote-ai.cloud,https://admin.carenote-ai.cloud` |
| `APK_BUCKET_HOST` | fe | 평문(계정 ID → 열린 질문 3) |
| `PUSH_PROVIDER`, `GOOGLE_APPLICATION_CREDENTIALS` | worker | FCM 값이 들어오기 전까지 `fake` |
| `LLM_PROVIDER` | worker | LiteLLM이 생기기 전까지 `mock` |

- AWS 자격 증명은 넣지 않습니다(Pod Identity). `S3_ENDPOINT`·`SQS_ENDPOINT`도 넣지 않습니다(실제 AWS)
- Secrets Manager 값은 사용자가 CLI로 넣습니다(값이 state·저장소에 남지 않게). 넣을 명령은 작업할 때 한 줄씩 안내합니다

## 태그 자동 갱신 (`build.yml`)

빌드가 끝나면 job 하나가:
1. `actions/create-github-app-token`으로 `ai-care-deploy` 토큰(1시간) 발급(`DEPLOY_APP_ID`, `DEPLOY_APP_PRIVATE_KEY`, 12/4 등록)
2. 빌드한 서비스마다 `kustomize edit set image`로 태그 변경. `worker` 이미지는 `worker-emergency` 매니페스트에 반영
3. 커밋 메시지에 원본 커밋·실행 링크, `main`에 바로 push. 앞질러지면 `pull --rebase` 후 3회까지 재시도

## 작업 순서

1. 이 스펙 승인
2. 사용자: Secrets Manager 값 넣기(`api/jwt-key`, `redis/password`), 열린 질문 1에 따른 DB 계정
3. `ai-care-deploy` PR: redis → fe → api(+마이그레이션) → worker-emergency·dlq-handler. 태그는 현재 ECR 최신(`5785c2e1985f`, FE는 `44e2fd6c11aa`)
4. `ai-care-service` PR: `build.yml` 태그 갱신 job
5. 시험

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
- 먼저 묻기: DB 계정·권한(열린 질문 1), 마이그레이션 첫 실행(DB 스키마 변경), Ingress 공개
- 하지 않음: 시드 자동 실행, 앱 코드 수정(KMS 연결 등은 풀스택), 계정 ID를 저장소에 적기

## 완료 조건

- [ ] 스펙 승인
- [ ] Secrets Manager 값·DB 계정 준비(사용자)
- [ ] 서비스 매니페스트 병합, ArgoCD 전부 Synced/Healthy, 두 호스트 HTTPS 응답
- [ ] 마이그레이션 Job 성공
- [ ] `build.yml` 태그 갱신, 병합 한 번으로 새 Pod까지 확인
- [ ] 다음 날 아침 원복에 포함돼 정상

## 열린 질문

1. **앱 DB 계정.** 추천: `db-init`이 `app` 역할을 만들고(마이그레이션이 표를 만들므로 `aicare` DB 스키마 권한), 비밀은 새 보관함 `ai-care/api/db`(Terraform 껍데기 + 사용자가 값). 마스터 계정을 앱에 쓰지 않습니다. 대안: 마이그레이션 Job만 마스터, 앱은 `app` 계정(DML만) — 더 안전하지만 권한 설계가 늘어 12/10 이후로
2. **정기 워커.** `worker` 이미지는 긴급 큐 처리가 항상 켜지고, 보고서 큐 처리는 `S3_BUCKET`이 있을 때만 켜집니다. IAM은 `worker-emergency`(긴급 큐만)와 `worker-regular`(보고서 큐·S3·Bedrock·SES)로 나뉘어 있어, 어느 역할로 띄워도 한쪽 큐에서 `AccessDenied`가 납니다. 추천: 이번에는 `worker-emergency`만 `S3_BUCKET` 없이 띄워 보고서 처리를 끕니다. 풀스택에 큐 선택 설정(예: `WORKER_QUEUES=emergency|report`)을 요청하고, 생기면 같은 이미지로 `worker-regular`를 더합니다. 그때까지 운영에서 보고서 생성은 동작하지 않습니다
3. **계정 ID가 들어간 값**(큐 URL, 버킷 이름, `APK_BUCKET_HOST`). 비밀은 아니지만 저장소에 계정 ID를 적지 않는 규칙이 있습니다. 추천: tf-ephemeral이 아침마다 `app` 네임스페이스에 ConfigMap `aws-endpoints`를 만들어 줍니다(값은 persistent output에서 읽음, 사람 손 입력 없음). 대안: Secrets Manager 보관함에 JSON으로 넣고 ExternalSecret으로 읽기(값을 손으로 넣어야 함)
