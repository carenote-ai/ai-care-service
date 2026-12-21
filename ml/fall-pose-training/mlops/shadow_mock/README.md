# 섀도 판정 Job 연출 데이터 (로컬 전용)

뷰 `ml_shadow_incidents`와 표 `shadow_predictions`(#203)가 생기기 전에 섀도 판정 Job(`mlops/shadow_predict.py`)을 시험하는 대역입니다.
진짜와 칸이 같은 표를 `shadow_mock` 스키마에 만들고, 손으로 만든 자세로 사건 7건을 넣습니다. 실제 사건 좌표는 쓰지 않습니다.

## 돌리기 (`ml/fall-pose-training`에서)

```bash
pip install -r requirements-job.txt pytest
# 로컬 PostgreSQL (infra/local/compose.yaml 의 postgres 등). 운영 DB에 넣지 않습니다.
export DB_URL=postgres://<사용자>@localhost:5432/<DB>

python -m mlops.shadow_mock.make_mock     # shadow_mock 스키마를 새로 만들고 사건 7건을 넣음
python -m mlops.shadow_predict --config ../../config/detection.yaml \
  --schema shadow_mock --onnx <모델 파일> --model-version local
SHADOW_TEST_DB_URL=$DB_URL python -m pytest tests -q
```

평가 Job(`mlops/shadow_eval.py`)은 섀도 판정 뒤에 돌립니다. 대역 표 `ml_training_incidents`에 사건마다 결과 분류·오탐 사유·종료 수단을 넣어 두었습니다.
운영 MLflow에 연출 지표가 섞이지 않게 로컬 저장소를 씁니다.

```bash
MLFLOW_TRACKING_URI=sqlite:///eval-mlflow.db python -m mlops.shadow_eval --schema shadow_mock
# 출력만: python -m mlops.shadow_eval --schema shadow_mock --no-mlflow
```

진짜 모델로 돌리면 판정 2건이 모두 맞아 `agreement 1`, 위험한 놓침 0, 건너뜀 4(`LOW_FPS` 2, `NO_Z`, `NO_PERSON`)입니다.

## 재학습 Job (`mlops/train.py`, #202)

학습용 라벨 사건을 더 넣고(`--train-extra`, 넘어짐·앉기 번갈아, 대상자 10명), 로컬 MLflow로 돌립니다.
게이트는 AI Hub 검증 클립과 대상자 단위로 고정한 평가 사건으로 `@champion`과 새 모델을 함께 잽니다.

```bash
python -m mlops.shadow_mock.make_mock --train-extra 130
python -m mlops.aihub_pack --npy-root pose_npy --out aihub_pack.npz   # 한 번만. AI Hub 좌표(공개 데이터)에서 게이트·되풀이 창
# 로컬 MLflow에 champion(device/<sha>.onnx, torch/model.safetensors, 태그 model_sha256)과 aihub-pack run 을 올린 뒤
MLFLOW_TRACKING_URI=sqlite:///train-mlflow.db python -m mlops.train --config ../../config/detection.yaml --schema shadow_mock
```

끝까지 시험(`tests/test_train.py::test_end_to_end_on_mock`)이 위 준비를 대신 합니다.

```bash
SHADOW_TEST_DB_URL=$DB_URL TRAIN_TEST_PT=models_fps/15/depthwise_mstcn.pt \
  TRAIN_TEST_ONNX=<champion 기기 모델> TRAIN_TEST_PACK=aihub_pack.npz python -m pytest tests/test_train.py -q
```

- 130건이면 평가 대상자 2명의 사건이 라벨마다 10건을 넘어 게이트를 통과하고 `@champion`이 v2로 옮겨 갑니다. 80건이면 "평가 건수 부족"으로 v2는 등록만 됩니다
- 바로 다시 돌리면 "주기 전"으로 학습하지 않습니다

## 기대 결과

- 고른 사건 6건(LYING_TO_FALL은 고르지 않음), 씀 2건, 건너뜀 4건(NO_Z 1건, NO_PERSON 1건, LOW_FPS 2건)
- 건너뛴 4건도 `skip_reason`과 함께 행으로 남고 `fall_prob`·`predicted_fall`은 비어 있습니다(#875)
- 두 번째 실행: 고른 사건 0건. 같은 모델 버전으로는 판정한 사건도 건너뛴 사건도 다시 고르지 않습니다
- 진짜 모델 파일(`fall-filter` v1)로 돌리면 `fall_15fps`의 `fall_prob`가 `sit_15fps`보다 높아야 합니다. 합성 자세라 점수 크기 자체는 의미가 없습니다

```sql
SELECT i.incident_id, p.fall_prob, p.predicted_fall, p.skip_reason
FROM shadow_mock.shadow_predictions p JOIN shadow_mock.ml_shadow_incidents i USING (incident_id)
ORDER BY i.detected_at;
```

## 뷰가 생기면

- `shadow_mock` 스키마와 이 폴더를 지우고, Job은 `--schema` 없이(기본 `public`) `ml_job` 계정으로 돌립니다
- 감지 앱 버전 2 APK가 나간 뒤 실제 연출 사건(`is_test`)으로 다시 확인합니다
