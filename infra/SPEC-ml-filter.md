# Spec 초안: ml-filter (낙상 오탐 필터 MLOps) — 확정 전

- 상태: **진행 확정(12/15 사용자 결정).** 외부 일정과 무관하게 합니다. app 노드 3대로 자리를 마련했습니다(4.3). 나머지 절은 구현하면서 확정합니다.
- 12/7 갱신: 풀스택 답변(명세 8장 v0.17)과 12/6 요청 결정 2·3·5 반영. 학습은 자동(매시 점검), Job은 뷰만 읽음, 계정 `ml_job`.
- 근거: `../docs/04-infra/인프라_구성.md` v0.7 (3.6·3.7·3.10·3.15-b·3.17·6장), persistent 코드(`terraform/persistent/s3.tf`·`iam.tf`·`rds.tf`)
- 모듈 id 제안: **`ml-filter`** (의존: `tf-persistent`, `gitops`). 작업 지도(`SPEC.md`)에는 승인 후 추가합니다.

## 1. 목표

낙상 경보의 10초 좌표와 1·2차 담당자 조치를 라벨로 써서 "오탐 필터" 모델을 학습·평가·교체합니다. 모델은 **경보를 지우지 않고 섀도 판정만 기록**합니다. 119 흐름(긴급 워커·체인 타이머)에는 들어가지 않습니다.

## 2. 요청안 대비 바꾼 점 (검토 결과)

| # | 요청안 | 문제 | 수정안 |
|---|---|---|---|
| A | 기존 워커가 `models:/fall-filter@champion`을 불러 섀도 판정 | 워커는 **TypeScript(Node.js)**입니다(인프라 2장). MLflow 모델(pyfunc·skops)은 Python에서만 불러올 수 있습니다. 긴급 워커에 넣으면 119 경로에 새 의존이 생깁니다 | **섀도 판정을 Python 배치 Job(CronJob)으로 분리.** 새 이벤트의 좌표를 읽어 판정하고 RDS `shadow_predictions`에 씁니다. 섀도는 실시간일 필요가 없습니다. 긴급 워커는 건드리지 않습니다 |
| B | `mlflow`·`ml-train` 둘 다 models 버킷 읽기·쓰기 | MLflow 서버를 **아티팩트 프록시 모드**(`--artifacts-destination s3://…/mlflow`)로 띄우면 클라이언트는 HTTP로만 올리고 받습니다. S3 권한은 서버 역할만 있으면 됩니다 | 학습·섀도 Job은 **S3 권한 없음**(데이터는 RDS, 2장 C) |
| C | 좌표는 data 버킷 `ml/fall-windows/…`, 라벨은 `fall_labels` | 명세서에 이미 있습니다: 좌표 `incident_clips.frames`(DB JSON, 12/1 확정), 라벨 `incidents.outcome`(`REAL_FALL`·`FALSE_ALARM`·`OTHER`), 사유 `false_alarm_reason`, 연출 구분 `is_test` | **S3 좌표 저장과 `fall_labels`는 만들지 않습니다.** 학습·섀도 Job은 RDS를 읽습니다. 그래서 `ml-train` IAM 역할이 필요 없고, persistent 변경은 **`mlflow` 역할 1개 + 비밀 1개**입니다 |
| D | 노트북 직접 업로드 불가 → 학습은 클러스터 안에서만 | 결론은 맞지만 이유가 다릅니다. 프록시 모드면 노트북에서도 `kubectl port-forward`로 MLflow에 기록할 수 있습니다. 막히는 것은 **좌표 데이터 읽기**입니다(RDS는 private) | 학습은 클러스터 안에서만 합니다. 이렇게 하면 개인정보가 노트북에 내려오지 않는 장점도 있습니다. 노트북에서는 공개 데이터셋과 연출 데이터로만 실습합니다 |

## 3. 구성

```
RDS 뷰 ml_training_incidents (좌표·라벨) ───────┐
(앱 마이그레이션이 만듦, 원본 테이블은 읽지 않음) ┤
                                                ▼
                  [CronJob] ml-train (Python, ECR 이미지, 매시 점검: 7일 경과 + 새 라벨일 때만 학습, 수동 실행도 됨)
                    학습 → 고정 테스트셋 평가 → 챔피언 비교 게이트 → 통과 시 등록·@champion 이동
                                                │ HTTP
                                                ▼
                  [Deployment] mlflow (1개, app 노드)
                    backend: RDS DB `mlflow` / artifacts: models 버킷 mlflow/ (프록시)
                                                ▲ HTTP
                  [CronJob] ml-shadow (Python, 1시간마다)
                    @champion 불러 뷰 ml_shadow_incidents의 새 사건 판정 → RDS aicare.shadow_predictions
```

- 네임스페이스: `ml` (mlflow, ml-train, ml-shadow)
- 외부 노출 없음. MLflow UI는 `kubectl port-forward`로만 봅니다(Ingress 없음).
- 제외: Kubeflow 전체·KFP·KServe·별도 서빙 서버. 다단계 DAG가 필요해지면 Argo Workflows를 검토합니다.

## 4. 확인 항목별 결과

### 4.1 persistent 영향 (IAM·S3)

| 역할 | 권한 | 비고 |
|---|---|---|
| `ai-care-mlflow` (신규) | models `ListBucket`(prefix `mlflow/`), `mlflow/*` Get·Put·Delete | models는 SSE-S3라 KMS 권한 불필요 |
| 학습 Job | 스냅샷 전용 역할(12/17, #814) | 데이터는 RDS(DB 계정), 모델은 MLflow HTTP(2장 B·C). 학습 스냅샷만 S3 `data` 버킷 `ml-snapshots/` 읽기·쓰기와 그 경로의 KMS 사용(4.6의 3번) |
| 섀도 Job | IAM 역할 없음 | 데이터는 RDS(DB 계정), 모델은 MLflow HTTP(2장 B·C) |

- Pod Identity 연결은 ephemeral `pod_identity.tf`의 맵에 `"ml/mlflow"` 하나만 추가합니다.
- RDS 접속 비밀: Secrets Manager 보관함 `ai-care/mlflow/db` 1개를 추가합니다(값은 기존 규칙대로 인프라 담당이 CLI로 넣음). ESO가 `ml` 네임스페이스 Secret으로 내려 줍니다. ESO 역할은 이미 `ai-care/*`를 읽을 수 있어 바꿀 필요가 없습니다.
- 학습·섀도 Job의 DB 계정은 `ml_job` 하나입니다(12/6 결정 3). 계정은 `db-init` Job이 만들고 비밀번호는 보관함 `ai-care/ml/db`에 둡니다. 권한은 앱 마이그레이션이 `GRANT`로 겁니다: `ml_training_incidents`·`ml_shadow_incidents` SELECT, `shadow_predictions` SELECT·INSERT·UPDATE. 원본 테이블(`incidents`, `incident_clips`)은 읽지 못합니다. Grafana 읽기 전용 계정은 `db-init`이 만듭니다.
- 설정 값은 `config/detection.yaml`의 `common.ai` → `profiles.<profile>.ai` 순으로 덮어써 읽습니다(앱과 같은 규칙, 12/6 결정 5). 같은 파일을 `ml` 네임스페이스 ConfigMap으로도 만듭니다.

### 4.2 RDS

| 항목 | 안 |
|---|---|
| 만드는 방법 | **`db-init` Job에 합침(12/6 결정 3, 이전 이름 `mlflow-db-init`)**. 이 Job은 `grafana`·`mlflow` DB와 계정, `ml_job` 계정, `vector` 확장을 함께 만들고 ArgoCD PreSync wave -1로 앱 마이그레이션보다 먼저 돕니다: 마스터 비밀(ESO)로 접속해 `CREATE ROLE mlflow LOGIN PASSWORD …`, `CREATE DATABASE mlflow OWNER mlflow`, `REVOKE CONNECT ON DATABASE aicare FROM PUBLIC`(필요한 계정에는 다시 GRANT)를 실행합니다. 이미 있으면 건너뛰도록 멱등하게 만듭니다. Terraform `postgresql` 공급자는 RDS가 private이라 VPC 밖 실행기에서 접속할 수 없어 쓰지 않습니다 |
| 스키마 | MLflow 서버가 시작할 때 빈 DB에 테이블을 만듭니다. 버전을 올릴 때는 `mlflow db upgrade`를 실행해야 합니다. 이미지 태그를 고정합니다 |
| 크기 | **db.t4g.micro로 충분합니다**(추정). 데이터는 실험 수백 건, 수 MB 수준입니다. 연결 수가 위험 요소입니다: micro(1GiB)의 `max_connections` 기본값은 약 80~110입니다(공식값은 `DBInstanceClassMemory/9531392`, 실측 필요). MLflow는 SQLAlchemy 풀을 워커마다 잡으므로 `--workers 1`과 `MLFLOW_SQLALCHEMYSTORE_POOL_SIZE=2`, `MLFLOW_SQLALCHEMYSTORE_MAX_OVERFLOW=0`으로 묶습니다(환경변수 이름은 착수 시 공식 문서로 확인). **12/22 변경:** 풀 크기를 줄이면 동시 4건에도 30초씩 멈추고 `MAX_OVERFLOW=0`은 무시돼, `NullPool`과 DB 계정 연결 한도 8로 바꿈(ai-care-deploy #90) |
| 가용성 | 다중 AZ와 매일 정지·시작을 그대로 따릅니다. RDS가 정지돼 있으면 MLflow도 쓸 수 없습니다(앱과 같음) |

### 4.3 app 노드 메모리

12/15 결정: **app 노드를 2대에서 3대로 늘립니다**(12/16 원복부터).

- 기준은 `KubeMemoryOvercommit`입니다. 노드 1대가 빠져도 남은 노드에 모든 Pod의 requests 합이 들어가야 합니다.
- 2대일 때(12/15 requests 조정 뒤): 기준은 노드 1대 몫 7080Mi, requests 합은 약 6928Mi로 여유가 151.8Mi였습니다(측정). mlflow 하나만 올려도 넘칩니다.
- 3대일 때: 기준은 노드 2대 몫 14160Mi입니다. 아래 표를 모두 더해도 약 8.6GiB라 여유가 약 5.5GiB 남습니다(계산).
- Karpenter·노드 0↔1 방식은 쓰지 않습니다. mlflow는 상시 있어야 하고(매시 점검·섀도 판정이 `@champion`을 읽음), 매일 destroy하는 클러스터에서 Terraform 밖 EC2가 생기기 때문입니다.

| Pod | requests | limits | 실행 시간 |
|---|---|---|---|
| mlflow (gunicorn 워커 1개) | cpu 100m, mem 384Mi | mem 768Mi | 항상(1개) |
| ml-train CronJob | cpu 500m, mem 1Gi | mem 2Gi | 매시 점검(학습 안 하면 수 초), 학습 때 수 분 |
| ml-shadow CronJob | cpu 100m, mem 256Mi | mem 512Mi | 1시간마다, 1분 안쪽 |
| db-init Job | 50m / 64Mi | 128Mi | 배포마다(멱등) |

- 상시 추가분은 requests 기준 약 0.6GiB이고, 학습할 때 1GiB가 더 듭니다.
- 규칙: **부하 시험·시연 중에는 학습 Job을 돌리지 않습니다.**
- 학습 모델은 좌표 시계열 이진 분류(트리·소형 모델)라 CPU 2GB 안을 가정합니다. 실습에서 잰 값으로 바꿉니다.

### 4.4 비용 ($260 예산)

| 항목 | 추정 |
|---|---|
| RDS | 같은 인스턴스라 $0 |
| S3 models `mlflow/` | 수십 MB, 월 $0.01 미만 |
| ECR 이미지(Python+sklearn 약 0.5~1GB) | 월 $0.1 |
| Secrets Manager 보관함 1개 | 월 $0.4 |
| 노드 | app 노드 1대 추가, 아래 참고 |
| **합계(노드 제외)** | **월 $1 미만** |

- **노드:** app 노드 3번째 1대가 12/16부터 약 125시간(추정) 약 $13 더 듭니다(인프라 6.1에 반영).

### 4.5 일정

| 시기 | 할 일 |
|---|---|
| 12/15 | app 노드 3대(12/16 원복부터) |
| 다음 | persistent 역할·비밀·ECR → gitops `ml` 앱(mlflow) → 학습·섀도 이미지와 Job |
| 데이터 | 풀스택 뷰·테이블(#201·#203)이 생기기 전에는 연출 데이터로 Job을 시험합니다 |

### 4.6 보안팀 검토 포인트

1. **모델 파일 공급망**
   - pickle·joblib로 직접 불러오지 않습니다. 판정 모델은 ONNX이고 MLflow 태그 `model_sha256`과 해시를 대조합니다. 이어 학습 가중치는 safetensors입니다(코드 실행 없음). 불러오는 형식을 넓힐 때는 보안 확인을 받습니다(보안 확인 12/21, #974).
2. **MLflow 서버에 인증이 없습니다**(기본값). 클러스터 안 누구나 모델을 등록하고 `@champion` 별칭을 옮길 수 있습니다.
   - NetworkPolicy로 `ml` 네임스페이스 안에서 오는 접근만 허용합니다.
   - 별칭 이동은 게이트 Job만 합니다.
   - 섀도라 경보에는 영향이 없지만 보안팀 의견을 받습니다.
3. **좌표 데이터의 개인정보 범위**
   - 신체 랜드마크 좌표는 영상이 아니지만, 이벤트·입소자와 연결되면 개인 관련 정보로 볼 수 있습니다.
   - 학습할 때는 `outcome`만 쓰고 담당자 ID(`outcome_by`)는 읽지 않습니다. 뷰에 그 칸이 없어 읽을 수도 없습니다.
   - **30일 넘는 보관: 보안 검토 결과 A 조건부 허용(12/17, #814).** 원본 `incident_clips`는 보고서 승인 후 30일에 그대로 지우고, 평가 k8s Job이 식별 값을 뺀 학습 스냅샷을 따로 남깁니다. 식별 값을 뺀 좌표·라벨은 가명정보로 보고, 과학적 연구 목적이라 동의 없이 처리합니다(개인정보 보호법 제28조의2).
   - 스냅샷에 넣는 값: 좌표 `frames`, `fps`, `landmark_model`, `schema_version`, 라벨, `start_type`. 시각은 클립 안의 상대 시각만 둡니다.
   - 처음부터(MVP 포함) 지킬 것:
     - 빼는 값: 사건 ID, 기기 ID, 대상자, 담당자, 절대 시각(사건 시각), 카메라 위치.
     - 스냅샷 번호는 임의 번호입니다. 사건 ID의 해시를 쓰지 않고, 사건 ID와 스냅샷 번호의 대응표를 만들지 않습니다.
     - 같은 사건은 한 번만 복사합니다(예: 라벨이 확정된 지 하루 지난 사건만 그날 Job이 복사). 스냅샷 쪽에 사건을 되짚는 값을 남기지 않습니다.
     - 연출 사건(`is_test`)은 따로 두거나 뺍니다.
   - 보관 기간: MVP는 프로젝트 기간(종료 때 일괄 삭제), 실제 운영은 1년 `[제안]`. S3 수명 주기 규칙으로 자동 삭제하고, 버전 관리가 켜진 버킷이면 이전 버전도 같은 시점에 지웁니다.
   - 실제 운영 데이터를 넣기 전 조건(MVP는 가상 데이터라 나중에 갖춤):
     - 저장 위치 **(12/17 인프라 결정):** `data` 버킷(SSE-KMS)의 `ml-snapshots/` 경로. 버킷 정책으로 이 경로는 학습 Job 역할 말고는 모두 거부합니다(API·정기 워커의 `data/*` 권한에도 우선). 이 경로에만 수명 주기 규칙을 따로 걸어 현재 버전과 이전 버전을 같은 시점에 지웁니다. `models` 버킷은 SSE-S3이고 vLLM이 버킷 전체를 쓰고 있어 고르지 않았습니다.
     - MLflow 접근 **(12/17 인프라 결정, 보안 선택지 나):** 스냅샷은 MLflow 아티팩트로 넣지 않고 위 S3 경로에만 둡니다. MLflow run에는 스냅샷 경로와 SHA-256만 기록합니다. MLflow로 보내면 `models` 버킷에 저장되고, `ml` 네임스페이스의 모든 Pod가 받을 수 있기 때문입니다. MLflow 자체(모델 파일·지표·별칭)의 접근 제한은 VPC CNI 네트워크 정책을 켜는 #873에서 따로 합니다.
     - 가명처리 적정성 검토(좌표만으로 사람을 알아볼 수 없는지)와 가명정보 처리 기록(제28조의4)
     - 동의서 3.1 고지에 "식별 값을 뺀 관절 좌표와 판정 결과를 낙상 감지 모델 개선에 1년간 이용" 추가. 서비스를 종료한 대상자의 스냅샷은 개인별 삭제 대상에서 뺀다는 내용도 적음(제28조의7, 대응표가 없어 골라낼 수 없음)
   - `개인정보_처리_기준.md` 7장·3.1과 명세 결정 119는 보안 파트가 고칩니다.
4. **이미지:** ECR 이미지 스캔(기존 3.12 규칙)과 의존성 버전 고정.

## 5. 경계

- 항상: 섀도 판정만 기록, 경보 경로(긴급 워커·DLQ·체인)에 의존 추가 금지, 모든 Pod에 requests·limits
- 먼저 묻기: persistent IAM·Secrets 변경과 apply, RDS DB·계정 생성 Job 실행, app 노드 수 변경
- 절대 안 함: 모델로 경보를 지우거나 늦추기, 좌표 데이터를 노트북·외부로 내려받기, MLflow 외부 노출, **섀도 판정을 담당자 화면에 보여 주기**(조치 판단이 모델 쪽으로 기울어 라벨이 오염되고, 실제 낙상을 오탐으로 넘길 위험)
- 섀도 결과 보기: 담당자 앱이 아니라 운영용 Grafana 대시보드(PostgreSQL 데이터소스, 읽기 전용 DB 계정)에서 판정과 라벨을 나란히 비교합니다. 풀스택 화면 작업은 없습니다

## 6. 성공 기준

- [ ] `ml-train` Job 1회로 run·지표·모델이 MLflow에 남고, 게이트 통과 시 `@champion`이 이동한다
- [ ] 마지막 학습 뒤 7일이 안 됐거나 새 라벨이 없으면 `ml-train`이 학습 없이 바로 끝난다
- [ ] `ml_job` 계정으로 `incidents`를 직접 읽으면 권한 오류가 난다
- [ ] 클러스터를 destroy→apply한 뒤에도 실험 기록과 `@champion`이 그대로 있다(RDS·S3)
- [ ] `ml-shadow`가 새 이벤트를 판정해 `shadow_predictions`에 쓰고, 긴급 경보 지연(p95 10초)에 변화가 없다
- [ ] 신뢰 목록 밖 타입이 든 모델 파일은 로딩이 실패한다(테스트)
- [ ] `ml` 네임스페이스 밖에서 MLflow 접근이 차단된다

## 7. 열린 질문

1. `outcome` 입력이 필수인지(풀스택)
2. Job용 DB 계정과 `shadow_predictions` 테이블: 앱 마이그레이션에 넣을지(풀스택)
3. 좌표 형식 버전 필드(`schemaVersion`) 추가 여부(contracts, 팀원 승인)
4. ~~학습용으로 30일 넘게 보관할지~~ → 보안 검토 결과 A 조건부 허용(12/17, #814). 4.6의 3번. 저장 위치는 `data` 버킷 `ml-snapshots/`, MLflow에는 경로·해시만(12/17 인프라 결정)

---

## 부록: `인프라_구성.md`에 넣을 절 초안 (3.21)

### 3.21 낙상 오탐 필터 MLOps (초안, 12/4, 확정 전)

| 항목 | 내용 |
|---|---|
| 목적 | 낙상 경보의 10초 좌표와 1·2차 조치 라벨로 오탐 필터를 학습·평가·교체합니다. **섀도 판정만 기록하고 경보는 바꾸지 않습니다** |
| 구성 | MLflow 서버 1개(`ml` 네임스페이스, app 노드, backend RDS DB `mlflow`, 아티팩트 S3 `models/mlflow/` 프록시), 학습 Job(수동), 섀도 판정 CronJob(1시간). 모두 Python, ECR 이미지, ArgoCD 관리 |
| 제외 | Kubeflow·KFP·KServe: 매일 지우는 클러스터, app 노드 메모리(t3.large×3), KFP 자체 상태(MySQL·MinIO). Node.js 워커 안의 실시간 추론: 119 경로에 의존이 생김 |
| 데이터 | 새 저장소 없음. 좌표 `incident_clips`, 라벨 `incidents.outcome`, 판정 결과 `shadow_predictions`(신규 테이블 1개) |
| 권한 (3.17) | 역할 1개 추가(`mlflow`: models `mlflow/` 읽기·쓰기). 학습·섀도 Job은 IAM 역할 없이 DB 계정만 씁니다 |
| 비밀 (3.16) | `ai-care/mlflow/db` 1개 추가 |
| 메모리 (3.15-b) | 상시 +0.4~0.8GB, 학습 시 +2GB. 부하 시험·시연 중에는 학습하지 않습니다 |
| 비용 (6장) | 월 $1 미만(추정) + app 노드 1대 추가 약 $13(12/16~) |
| 일정 | 12/15 진행 확정. app 노드 3대(12/16~) → persistent → gitops `ml` 앱 → Job |
| 보안 검토 | 모델 로딩은 ONNX 해시 대조·safetensors(보안 확인 12/21, #974), MLflow 무인증 → NetworkPolicy, 좌표의 개인정보 범위·보관 기간 |
