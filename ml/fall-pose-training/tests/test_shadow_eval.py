"""섀도 판정 적합성 평가 Job(mlops/shadow_eval.py) 시험.

- 지표 계산은 DB 없이 행을 직접 만들어 봅니다.
- DB 시험은 SHADOW_TEST_DB_URL(로컬 PostgreSQL)이 있을 때만 돕니다: 연출 데이터 → 섀도 판정 → 평가.
- MLflow 기록은 임시 sqlite 저장소에 남겨 봅니다.

실행(ml/fall-pose-training 에서): python -m pytest tests -q
"""
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from mlops import shadow_eval as se  # noqa: E402


def row(pred, label, reason=None, close="PHONE", is_test=True, skip=None, version="1"):
    return se.Row(version, None if skip else pred, skip, label, reason, close, is_test)


def test_confusion_and_rates():
    rows = [
        row(True, "REAL_FALL"),  # 맞음
        row(False, "REAL_FALL", close="VISIT"),  # 위험한 놓침
        row(False, "FALSE_ALARM", "SIT_OR_LIE", is_test=False),  # 오탐을 거름
        row(True, "FALSE_ALARM", "PICK_UP"),  # 오탐을 못 거름
        row(None, "REAL_FALL", skip="NO_Z"),
        row(None, "FALSE_ALARM", skip="LOW_FPS"),
        row(None, "FALSE_ALARM", skip="LOW_FPS"),
    ]
    m = se.metrics(rows)
    assert (m["labeled"], m["judged"], m["skipped"]) == (7, 4, 3)
    assert (m["tp"], m["fn_dangerous_miss"], m["fp"], m["tn"]) == (1, 1, 1, 1)
    assert m["agreement"] == 0.5
    assert m["dangerous_miss_rate"] == 0.5
    assert m["false_alarm_filtered_rate"] == 0.5
    assert m["skipped_LOW_FPS"] == 2 and m["skipped_NO_Z"] == 1
    assert m["agreement_reason_SIT_OR_LIE"] == 1.0 and m["agreement_reason_PICK_UP"] == 0.0
    assert m["agreement_close_VISIT"] == 0.0 and m["n_close_PHONE"] == 3
    assert m["agreement_test_real"] == 1.0 and m["n_test_test"] == 3


def test_no_judged_rows_leaves_rates_out():
    m = se.metrics([row(None, "REAL_FALL", skip="NO_Z")])
    assert m == {"labeled": 1.0, "judged": 0.0, "skipped": 1.0, "tp": 0.0, "fn_dangerous_miss": 0.0,
                 "fp": 0.0, "tn": 0.0, "skipped_NO_Z": 1.0}


def test_log_to_mlflow(tmp_path, monkeypatch):
    import mlflow

    monkeypatch.setenv("MLFLOW_TRACKING_URI", f"sqlite:///{tmp_path}/mlflow.db")
    se.log_to_mlflow({"1": se.metrics([row(True, "REAL_FALL"), row(False, "FALSE_ALARM")])})
    runs = mlflow.search_runs(experiment_names=[se.EXPERIMENT])
    assert len(runs) == 1
    assert runs.iloc[0]["tags.model_version"] == "1"
    assert runs.iloc[0]["metrics.agreement"] == 1.0


DB_URL = os.environ.get("SHADOW_TEST_DB_URL")


@pytest.mark.skipif(not DB_URL, reason="SHADOW_TEST_DB_URL 없음")
def test_eval_on_mock_db():
    import psycopg2

    from mlops import shadow_predict as sp
    from mlops.shadow_mock.make_mock import load
    from tests.test_shadow_predict import dummy_model

    conn = psycopg2.connect(DB_URL)
    try:
        load(conn)
        sp.run(conn, sp.Scorer(dummy_model()), "test", 0.58, schema="shadow_mock")
        rows = se.fetch(conn, "shadow_mock")
    finally:
        conn.close()
    m = se.metrics(rows)
    # LYING_TO_FALL 은 판정하지 않아 빠짐. 판정 2건(fall_15fps·sit_15fps), 건너뜀 4건
    assert (m["labeled"], m["judged"], m["skipped"]) == (6, 2, 4)
    assert m["skipped_LOW_FPS"] == 2 and m["skipped_NO_Z"] == 1 and m["skipped_NO_PERSON"] == 1
    assert m["n_test_real"] == 1  # sit_15fps 만 실제 사건으로 둠
    assert m["tp"] + m["fn_dangerous_miss"] == 1 and m["tn"] + m["fp"] == 1
