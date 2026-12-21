# 낙상 오탐 필터 MLOps — 풀스택 공유 (초안, 12/4)

- 작성: 인프라
- 상태: **구상 단계, 확정 전.** 착수는 12/17 2차 멘토링 이후이고, 핵심 기능(119 흐름)보다 앞세우지 않습니다.
- 인프라 쪽 상세: `infra/SPEC-ml-filter.md`(초안)
- **12/7 갱신:** 풀스택 답변(상세 기능 명세서 8장, v0.17)과 12/6 요청 결정(`풀스택_요청_답변_1206.md`)을 반영했습니다. 4장 표 아래 "풀스택 답변" 참고.
- **12/19 갱신(#202):** 풀스택 답변에 학습 Job이 지킬 요구(#202-1), 설정 키(#202-2), 학습 뷰 칸(#202-3)을 더했습니다.

## 1. 한 줄 요약

낙상 사건의 **직전 10초 좌표**와 담당자가 남긴 **결과 분류**로 "오탐인지"를 맞히는 모델을 학습합니다. 모델은 **경보를 지우거나 늦추지 않습니다.** 판정을 따로 기록만 하고(섀도 모드), 담당자 판단과 얼마나 맞는지 비교합니다.

## 2. 풀스택에 미치는 영향 (요약)

| 구분 | 내용 |
|---|---|
| 새로 만들 것 | 테이블 1개(`shadow_predictions`), 읽기 전용 뷰 2개(`ml_training_incidents`, `ml_shadow_incidents`), Job 계정 `ml_job`에 거는 `GRANT`(모두 앱 마이그레이션) |
| 바꾸지 않는 것 | 화면, API, 긴급 워커, 알림 체인, 감지 앱 |
| 이미 있는 것을 그대로 씀 | `incident_clips.frames`(좌표), `incidents.outcome`·`false_alarm_reason`(라벨), `incidents.score`·`features`, `incidents.is_test` |

## 3. 이미 있는 데이터를 어떻게 쓰는지

명세서 07 데이터 모델 기준입니다.

| 용도 | 출처 | 비고 |
|---|---|---|
| 입력(좌표) | `incident_clips.frames` | MediaPipe Pose 33관절, 15fps, 10초. `schema_version` 2부터 `[x, y, z, 신뢰도]`, 1은 `[x, y, 신뢰도]`(z 없음). 판정은 2만 씁니다(#817) |
| 보조 입력 | `incidents.score`, `incidents.features` | 기존 규칙 기반 판정 값. 비교 기준(baseline)으로도 씁니다 |
| 라벨 | `incidents.outcome` | `REAL_FALL` → 실제 낙상, `FALSE_ALARM` → 오탐, `OTHER`·빈 값 → 학습에서 뺍니다 |
| 오탐 사유 | `incidents.false_alarm_reason` | 사유별 정확도를 따로 봅니다(`SIT_OR_LIE`, `PICK_UP` 등) |
| 연출 데이터 구분 | `incidents.is_test` | 연출로 만든 사건도 학습에 쓰되, 실제 사건과 지표를 나눠 봅니다 |

**처음 구상에서 바뀐 점:** 좌표를 S3에 따로 저장하는 방식과 `fall_labels` 테이블은 **필요 없습니다.** 이미 정해진 `incident_clips`와 `incidents.outcome`으로 충분합니다. 그래서 풀스택 요청 목록에 올려 둔 해당 항목은 내립니다.

## 4. 풀스택에 요청·확인할 것

| # | 내용 | 종류 | 급함 |
|---|---|---|---|
| 1 | **`outcome`이 빠짐없이 입력되는지.** 사건을 종료할 때 결과 분류가 비어 있으면 그 사건은 학습에 쓸 수 없습니다. 종료 화면에서 필수로 받는지, 나중에 입력하는지 알려 주세요 | 확인 | 12/17 전 |
| 2 | **좌표 형식이 바뀌면 알려 주세요.** 모델은 `packages/contracts/messages/skeleton.ts`의 관절 순서에 의존합니다. 가능하면 clip에 형식 버전(예: `schemaVersion`, `landmarkModel`)을 넣는 것을 제안합니다. contracts 변경이라 팀원 승인이 필요합니다 | 제안 | 12/17 전 |
| 3 | **`shadow_predictions` 테이블을 앱 마이그레이션에 넣어 주세요**(스키마의 단일 기준을 유지하려고). 컬럼안은 5장에 있습니다. 쓰는 쪽은 인프라의 Python 배치 Job입니다 | 요청 | 착수 시 |
| 4 | ~~DB 계정~~ → **정함(12/6 결정 3):** 계정은 인프라, 권한은 마이그레이션. 아래 "풀스택 답변" 4번. Grafana 읽기 전용 계정은 인프라 `db-init`이 만듭니다 | 협의 | 착수 시 |
| 5 | **보관 기간과 학습 데이터:** 직전 10초 좌표(`incident_clips`)는 지금처럼 보고서 승인 후 30일 뒤 지웁니다(`retention.clip_after_report_day`). **정함(12/17, #814 보안 검토):** 인프라 평가 k8s Job이 식별 값(사건·기기·대상자·담당자 ID, 사건 시각, 카메라 위치)을 뺀 좌표·라벨만 학습 스냅샷으로 따로 남깁니다. 풀스택이 바꿀 것은 없습니다 | 알림 | - |
| 6 | **연출 데이터:** 시연·테스트 때 낙상과 오탐 동작(앉기, 물건 줍기)을 일부러 섞어 만들고, 결과 분류를 정확히 입력해 주시면 학습 데이터가 됩니다 | 부탁 | 테스트 기간 |

### 풀스택 답변 (명세 8장, 12/7 반영)

| # | 답 |
|---|---|
| 1 | **결과 분류 입력 보장.** 자동 신고 사건도 사건 보고서를 승인하려면 결과 분류가 있어야 해서 빠지지 않습니다(F-INC-04) |
| 2 | `incident_clips`에 `schema_version`, `landmark_model`을 더합니다(contracts 변경, 팀원 승인) |
| 3 | 테이블과 함께 **뷰 2개**를 마이그레이션에 넣습니다. Job은 원본 테이블을 읽지 않습니다. 학습 `ml-train` → `ml_training_incidents`, 섀도 판정 `ml-shadow` → `ml_shadow_incidents`(칸 `incident_id`, `start_type`, `is_test`, `detected_at`, `clips`. 라벨·대상자 ID 없음) |
| 3-1 | **학습 뷰에서 빼는 사건:** 낙상이 아닌 사건과 누움 확인에서 넘어온 사건, 대상자 본인이 닫은 사건(`SELF_CONFIRM`)과 새 사건으로 이어진 사건, 끝난 지 10분(`incident.reopen_window_min`)이 안 된 사건, 결과 분류가 없거나 `OTHER`인 사건, 클립이 없는 사건 |
| 4 | **계정(12/6 결정 3):** `ml_job` 계정은 인프라 `db-init` Job이 만들고, 권한은 앱 마이그레이션이 `GRANT`로 겁니다(두 뷰 SELECT, `shadow_predictions` SELECT·INSERT·UPDATE). 마이그레이션에 `CREATE ROLE`은 넣지 않습니다. 로컬은 `infra/local/init-db.sql`이 같은 계정을 만듭니다 |
| 5 | 좌표를 따로 복사하지 않고 기존 보존 기간을 따릅니다 |
| - | **자동 학습 요청(12/6 결정 2):** 받아들였습니다. `ml-train`을 매시 점검 CronJob으로 두고, 마지막 학습 뒤 `ai.retrain_interval_day`(7일)가 지났고 새 라벨이 있을 때만 학습합니다. "새 라벨"은 지난 학습 run에 기록한 사건 ID 목록과 지금 뷰의 사건 ID를 비교해 셉니다. 결과 분류는 보고서 승인 때 늦게 들어올 수 있어 `closed_at`으로는 셀 수 없기 때문입니다. **뷰에 칸을 더할 필요는 없습니다** |
| #202-1 | **학습 Job `ml-train`이 지킬 요구(#202, 명세 08 F-AI-02, 12/19 반영).** 값은 모두 `config/detection.yaml`에서 읽습니다(아래 7번). ① **자동 학습:** 정기 실행마다 "마지막 학습 뒤 `ai.retrain_interval_day`(7일)가 지났고 새로 확정된 라벨이 있는가"를 봅니다. 시각에 묶지 않아 클러스터가 꺼졌던 시간은 다시 켜진 뒤 따라잡고, 수동 실행도 됩니다(위 "자동 학습 요청" 줄). ② **최소 건수:** 라벨이 `ai.min_train_samples`(운영 200, 시연 20)보다 적거나 어느 라벨이든 `ai.min_samples_per_label`(운영 20, 시연 5)보다 적으면 학습하지 않고 이유를 MLflow에 남깁니다. ③ **1단계 모델:** 직전 10초 좌표와 특징값·의심 점수로 낙상인지 가르는 이진 분류이고, 규칙 기반 점수(`score`)를 비교 기준으로 같이 기록합니다. `start_type`이 `FALL`인 사건만 쓰고(`LYING_TO_FALL` 제외), `action_label`은 쓰지 않습니다(2단계용). 모델 구조는 12/18 인프라 결정으로 트리 계열이 아니라 지금 `@champion`(1D CNN)에서 이어 학습합니다(명세 F-AI-02 2번). ④ **평가 데이터:** 대상자 단위(`recipient_key`)로 나눠 같은 대상자는 학습·평가 한쪽에만 들어갑니다. ⑤ **교체 게이트:** 위험한 놓침 비율(실제 낙상을 오탐으로 판정한 비율) `ai.max_dangerous_miss_rate`(5%) 이하, 라벨마다 평가 `ai.min_eval_per_label`(10건) 이상, 지금 `@champion`보다 나빠지지 않음을 모두 넘을 때만 `@champion`을 옮깁니다. 별칭은 게이트만 옮깁니다. ⑥ **모델 파일:** pickle을 쓰지 않습니다. skops는 고정한 신뢰 타입 목록과 같을 때만 불러오고(대안 ONNX), 12/18 인프라 결정으로 판정은 ONNX, 이어 학습 가중치는 safetensors입니다. 모델 파일 로딩과 MLflow 인증은 **보안 확인 전**입니다 |
| #202-2 | **설정 키(#202 확인).** 공통 `common.ai`에 `retrain_interval_day`(7), `min_eval_per_label`(10), `max_dangerous_miss_rate`(0.05), 프로필 `profiles.<operation\|demo>.ai`에 `min_train_samples`(200 / 20), `min_samples_per_label`(20 / 5)가 있습니다. 앱의 설정 검사(`packages/shared/src/config`)는 다섯 키 중 하나라도 빠지면 실패합니다. Job은 `common.ai` 위에 `profile`이 가리키는 프로필의 `ai`를 덮어 읽으면 됩니다(지금 `mlops/train.py`의 `load_settings`가 이 방식) |
| #202-3 | **학습 뷰 `ml_training_incidents`의 칸(명세 07장 4-9).** `incident_id` 사건 · `recipient_key` 대상자 가명 ID(HMAC-SHA256, 원래 `recipient_id`는 없음. 보안 확인 전) · `start_type` `FALL` 또는 `LYING_TO_FALL` · `is_test` 연출 여부 · `detected_at` 감지 시각 · `config_version` 설정 버전 · `score`·`features` 규칙 기반 의심 점수와 특징값(비교 기준) · `clips` 카메라별 `device_id`·`detected`·`fps`·`frames`·`schema_version`·`landmark_model`(JSON 배열, 감지한 카메라가 앞) · `label` `REAL_FALL`·`FALSE_ALARM` · `false_alarm_reason` 오탐 사유 · `action_label` 최종 조치(`CALL_119` > `ON_SITE` > `FALSE_ALARM`, 2단계용) · `close_method` 종료 수단 · `closed_at` 종료 시각. `ml_job`은 이 뷰를 읽을 수 있고 원본 테이블은 읽지 못합니다(앱 DB 시험 `ml-training-view.db.test.ts`) |

## 5. 새 테이블안: `shadow_predictions`

공통 규약 9장(기본 컬럼, UTC, `<대상>_id`)을 따릅니다.

| 컬럼 | 형식 | 설명 |
|---|---|---|
| `id` | uuid | 기본 키 |
| `incident_id` | uuid, FK → `incidents` | 판정한 사건 |
| `model_name` | text | 예: `fall-filter` |
| `model_version` | text | MLflow 모델 버전 |
| `fall_prob` | real | 낙상 확률(0~1). 12/16 오탐 확률에서 바꿈(v1 모델 출력) |
| `predicted_fall` | bool | `shadow.record_threshold` 이상인지 |
| `predicted_at` | timestamptz | 판정 시각 |
| `created_at`, `updated_at` | timestamptz | 공통 |

- 유일 조건: (`incident_id`, `model_name`, `model_version`). 같은 사건을 같은 모델로 두 번 기록하지 않습니다.
- 외래 키는 `ON DELETE CASCADE`입니다. 사건은 지우지 않으므로 실제로 함께 지워지는 일은 없고, 좌표 보존 기간과는 관계가 없습니다(명세 부록 B 132번, 12/7 이유 정정).

## 6. 하지 않는 것 (중요)

- **섀도 판정을 담당자 화면에 보여 주지 않습니다.**
  - 담당자가 모델 판정을 보면 그 영향을 받아 조치하게 되고, 그 조치가 다시 라벨이 되어 학습 데이터가 오염됩니다.
  - 실제 낙상을 "모델이 오탐이래"라며 넘길 위험도 있습니다.
- 결과는 **운영용 Grafana 대시보드**에서만 봅니다. 사건별 판정과 담당자 결과 분류를 나란히 비교하고, "모델은 오탐이라는데 실제 낙상"인 건수를 따로 봅니다.
- 긴급 워커·알림 체인·119 흐름에는 아무것도 넣지 않습니다. 판정은 별도 Python 배치 Job이 1시간마다 합니다. 워커가 Node.js라 Python 모델을 직접 불러올 수 없다는 이유도 있습니다.
- 좌표나 라벨을 클러스터 밖(개인 노트북 등)으로 내려받지 않습니다.

## 7. 일정

| 시기 | 풀스택 | 인프라 |
|---|---|---|
| ~12/17 | 4장 1·2번 답변(질문만, 구현 없음) | 공개·연출 데이터로 실습 |
| 12/17 이후, 핵심 기능 안정 뒤 | 4장 3·4번(테이블 1개, 계정 권한) | MLflow·학습 Job·섀도 Job·대시보드 |
| 안 되면 | 없음 | 설계와 데이터 수집까지만 발표 |
