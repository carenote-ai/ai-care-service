"""섀도 판정 적합성 평가 k8s Job(ml-eval): shadow_predictions 의 판정을 학습용 뷰의 라벨과 맞춰 지표를 MLflow 에 남깁니다
(#203 F-AI-03 3·4번, infra/SPEC-ml-filter.md).

처리 순서
1. shadow_predictions(fall-filter)와 ml_training_incidents(담당자가 넣은 결과 분류 REAL_FALL·FALSE_ALARM)를 사건으로 붙임
   라벨이 아직 없는 사건(진행 중, 다시 열기 시간 안, 결과 분류 없음·OTHER)은 뷰에 없어 빠짐
2. 모델 버전마다 판정한 행(skip_reason 없음)으로 지표를 셈
   - 일치율: 판정(predicted_fall)과 라벨(REAL_FALL 이면 낙상)이 같은 비율
   - 위험한 놓침: 모델은 오탐이라는데 실제 낙상. 건수와 실제 낙상 중 비율(가장 중요)
   - 오탐 거름 비율: 실제 오탐 중 모델도 오탐이라고 한 비율
   - 오탐 사유별·종료 수단별·연출(is_test) 여부별 일치율, 건너뛴 사유별 건수
3. 모델 버전마다 MLflow 실험 fall-filter-shadow-eval 에 run 하나로 남김(라벨은 바뀔 수 있어 실행할 때마다 새 run)
   사건 ID·대상자·좌표는 남기지 않음. 건수와 비율만

사용(ml 이미지 안, /app 에서):
  DB_URL=postgres://... MLFLOW_TRACKING_URI=http://mlflow:5000 python -m mlops.shadow_eval
연출 데이터로 시험: mlops/shadow_mock/README.md
"""
from __future__ import annotations

import argparse
import os
from collections import Counter
from dataclasses import dataclass

MODEL_NAME = "fall-filter"
EXPERIMENT = "fall-filter-shadow-eval"


@dataclass(frozen=True)
class Row:
    model_version: str
    predicted_fall: bool | None  # 건너뛴 행은 None
    skip_reason: str | None
    label: str  # REAL_FALL | FALSE_ALARM
    false_alarm_reason: str | None
    close_method: str | None
    is_test: bool


def _rate(num: int, den: int) -> float | None:
    return num / den if den else None


def metrics(rows: list[Row]) -> dict[str, float]:
    """한 모델 버전의 행 → MLflow 지표. 분모가 0인 비율은 넣지 않음."""
    judged = [r for r in rows if r.skip_reason is None]
    real = [r for r in judged if r.label == "REAL_FALL"]
    false_alarm = [r for r in judged if r.label == "FALSE_ALARM"]
    tp = sum(r.predicted_fall for r in real)
    tn = sum(not r.predicted_fall for r in false_alarm)
    m: dict[str, float | None] = {
        "labeled": len(rows),
        "judged": len(judged),
        "skipped": len(rows) - len(judged),
        "tp": tp,
        "fn_dangerous_miss": len(real) - tp,
        "fp": len(false_alarm) - tn,
        "tn": tn,
        "agreement": _rate(tp + tn, len(judged)),
        "dangerous_miss_rate": _rate(len(real) - tp, len(real)),
        "false_alarm_filtered_rate": _rate(tn, len(false_alarm)),
    }
    for reason, n in Counter(r.skip_reason for r in rows if r.skip_reason).items():
        m[f"skipped_{reason}"] = n
    groups = {
        "reason": lambda r: r.false_alarm_reason if r.label == "FALSE_ALARM" else None,
        "close": lambda r: r.close_method,
        "test": lambda r: "test" if r.is_test else "real",
    }
    for prefix, key in groups.items():
        by: dict[str, list[Row]] = {}
        for r in judged:
            if k := key(r):
                by.setdefault(k, []).append(r)
        for k, rs in by.items():
            m[f"agreement_{prefix}_{k}"] = _rate(sum(r.predicted_fall == (r.label == "REAL_FALL") for r in rs), len(rs))
            m[f"n_{prefix}_{k}"] = len(rs)
    return {k: float(v) for k, v in m.items() if v is not None}


def fetch(conn, schema: str = "public") -> list[Row]:
    from psycopg2 import sql

    q = sql.SQL(
        "SELECT p.model_version, p.predicted_fall, p.skip_reason, t.label, t.false_alarm_reason, t.close_method, t.is_test "
        "FROM {s}.shadow_predictions p JOIN {s}.ml_training_incidents t USING (incident_id) "
        "WHERE p.model_name = %s"
    ).format(s=sql.Identifier(schema))
    with conn, conn.cursor() as cur:
        cur.execute(q, (MODEL_NAME,))
        return [Row(*r) for r in cur.fetchall()]


def log_to_mlflow(by_version: dict[str, dict[str, float]]) -> None:
    import mlflow

    mlflow.set_experiment(EXPERIMENT)
    for version, m in sorted(by_version.items()):
        with mlflow.start_run(run_name=f"{MODEL_NAME} v{version}"):
            mlflow.set_tags({"model_name": MODEL_NAME, "model_version": version, "kind": "shadow-eval"})
            mlflow.log_metrics(m)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--schema", default="public", help="뷰·표가 있는 스키마. 연출 데이터는 shadow_mock")
    p.add_argument("--no-mlflow", action="store_true", help="지표를 출력만 하고 MLflow 에 남기지 않음")
    a = p.parse_args()

    import psycopg2

    conn = psycopg2.connect(os.environ["DB_URL"])
    try:
        rows = fetch(conn, a.schema)
    finally:
        conn.close()
    by_version: dict[str, list[Row]] = {}
    for r in rows:
        by_version.setdefault(r.model_version, []).append(r)
    results = {v: metrics(rs) for v, rs in by_version.items()}
    keys = ("labeled", "judged", "agreement", "fn_dangerous_miss", "dangerous_miss_rate", "false_alarm_filtered_rate")
    for v, m in sorted(results.items()):
        print(f"{MODEL_NAME} v{v}: " + ", ".join(f"{k} {m[k]:g}" for k in keys if k in m))
    if not results:
        print("라벨이 붙은 판정 없음")
    elif not a.no_mlflow:
        log_to_mlflow(results)


if __name__ == "__main__":
    main()
