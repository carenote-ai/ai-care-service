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
