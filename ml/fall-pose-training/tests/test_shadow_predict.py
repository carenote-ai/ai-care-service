"""섀도 판정 Job(mlops/shadow_predict.py) 시험.

- 모델 파일은 저장소에 없으므로 입력 [1, 45, 110]·출력 fall_logit 모양만 같은 작은 ONNX 모델을 만들어 씁니다.
  점수 값은 의미가 없고, 고르기·건너뛰기·쓰기·다시 돌리기를 봅니다.
- DB 시험은 SHADOW_TEST_DB_URL(로컬 PostgreSQL)이 있을 때만 돕니다. shadow_mock 스키마를 새로 만듭니다.

실행(ml/fall-pose-training 에서): python -m pytest tests -q
"""
import os
import sys
from pathlib import Path

import numpy as np
import onnx
import pytest
from onnx import TensorProto, helper

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from mlops import shadow_predict as sp  # noqa: E402
from mlops.shadow_mock.make_mock import make_clip, mock_incidents  # noqa: E402

CONFIG = Path(__file__).resolve().parents[3] / "config" / "detection.yaml"


def dummy_model() -> bytes:
    """fall_logit = mean(X) * 4 - 1. 출력 순서를 type_logits 먼저 두어 이름으로 고르는지도 봄."""
    x = helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, 45, 110])
    fl = helper.make_tensor_value_info("fall_logit", TensorProto.FLOAT, [1])
    tl = helper.make_tensor_value_info("type_logits", TensorProto.FLOAT, [1, 4])
    nodes = [
        helper.make_node("ReduceMean", ["x", "axes"], ["m"], keepdims=0),
        helper.make_node("Mul", ["m", "w"], ["mw"]),
        helper.make_node("Add", ["mw", "b"], ["fall_logit"]),
        helper.make_node("ConstantOfShape", ["tshape"], ["type_logits"]),
    ]
    inits = [
        helper.make_tensor("axes", TensorProto.INT64, [2], [1, 2]),
        helper.make_tensor("w", TensorProto.FLOAT, [1], [4.0]),
        helper.make_tensor("b", TensorProto.FLOAT, [1], [-1.0]),
        helper.make_tensor("tshape", TensorProto.INT64, [2], [1, 4]),
    ]
    g = helper.make_graph(nodes, "dummy", [x], [tl, fl], inits)
    m = helper.make_model(g, opset_imports=[helper.make_opsetid("", 18)])
    m.ir_version = 9
    onnx.checker.check_model(m)
    return m.SerializeToString()


@pytest.fixture(scope="module")
def scorer():
    return sp.Scorer(dummy_model())


def test_threshold_from_config():
    assert sp.record_threshold(CONFIG) == pytest.approx(0.58)


@pytest.mark.parametrize("fps", [15, 14, 12, 11])
def test_resample_to_15fps(fps):
    clip = make_clip("fall", fps)  # 기기에서 잰 fps 는 15 근처로 흔들림
    arr = sp.clip_to_array(clip)
    last_ms = clip["frames"][-1]["t"]  # 첫 프레임부터 마지막 프레임 시각까지를 15fps 격자로
    assert arr.shape == (int(last_ms * 15 / 1000) + 1, 33, 4)
    assert 145 <= len(arr) <= 151


def test_skip_v1_low_fps_empty_short():
    assert sp.clip_to_array(make_clip("fall", 15, version=1)) == sp.Skip(sp.NO_Z)
    assert sp.clip_to_array(make_clip("fall", 10)) == sp.Skip(sp.LOW_FPS)
    assert sp.clip_to_array(make_clip("fall", 5)) == sp.Skip(sp.LOW_FPS)
    assert sp.clip_to_array(make_clip("empty", 15)) == sp.Skip(sp.NO_PERSON)
    short = make_clip("fall", 15)
    short["frames"] = short["frames"][:45]  # 0~2.93초 → 15fps 격자 45프레임, 창 1개
    assert sp.clip_to_array(short) == sp.Skip(sp.TOO_SHORT)


def test_incident_uses_best_clip_and_skips_when_none(scorer):
    fall, sit, v1 = make_clip("fall", 15, seed=1), make_clip("sit", 15, seed=2), make_clip("fall", 15, version=1)
    p_fall, p_sit = (scorer.clip_prob(sp.clip_to_array(c)) for c in (fall, sit))
    assert sp.predict_incident(scorer, [sit, fall]) == max(p_fall, p_sit)
    assert sp.predict_incident(scorer, [v1, sit]) == p_sit  # 건너뛴 클립은 빼고 판정
    assert sp.predict_incident(scorer, [v1]) == sp.Skip(sp.NO_Z)
    assert sp.predict_incident(scorer, []) == sp.Skip(sp.NO_CLIP)


def test_two_consecutive_windows():
    class Fixed(sp.Scorer):
        def __init__(self, probs):
            self.probs = np.array(probs)

        def window_probs(self, arr):
            return self.probs

    assert Fixed([0.1, 0.9, 0.2, 0.3]).clip_prob(None) == pytest.approx(0.2)  # 한 창만 튀면 낮게
    assert Fixed([0.1, 0.8, 0.7, 0.2]).clip_prob(None) == pytest.approx(0.7)


def test_window_starts_cover_clip():
    starts = sp.window_starts(150)
    assert starts[0] == 0 and starts[-1] == 150 - 45
    assert all(0 < b - a <= 8 for a, b in zip(starts, starts[1:]))  # 0.5초(7.5프레임) 간격
    assert sp.window_starts(45) == [0]


def test_clip_prob_is_probability(scorer):
    p = scorer.clip_prob(sp.clip_to_array(make_clip("fall", 15)))
    assert 0.0 <= p <= 1.0
    # 같은 입력이면 같은 점수
    assert p == scorer.clip_prob(sp.clip_to_array(make_clip("fall", 15)))


DB_URL = os.environ.get("SHADOW_TEST_DB_URL")


@pytest.mark.skipif(not DB_URL, reason="SHADOW_TEST_DB_URL 없음")
def test_run_on_mock_db(scorer):
    import psycopg2

    from mlops.shadow_mock.make_mock import load

    conn = psycopg2.connect(DB_URL)
    try:
        load(conn)
        first = sp.run(conn, scorer, "test", 0.58, schema="shadow_mock")
        assert first["고른 사건"] == 6  # LYING_TO_FALL 은 고르지 않음
        assert first["씀"] == 2
        assert first["건너뜀: NO_Z"] == 1
        assert first["건너뜀: NO_PERSON"] == 1
        assert first["건너뜀: LOW_FPS"] == 2

        second = sp.run(conn, scorer, "test", 0.58, schema="shadow_mock")
        assert second["고른 사건"] == 0  # 건너뛴 사건도 사유와 함께 남아 다시 고르지 않음(#875)

        other = sp.run(conn, scorer, "test2", 0.58, schema="shadow_mock")
        assert other["고른 사건"] == 6 and other["씀"] == 2  # 다른 모델 버전은 따로 기록

        names = {r["incident_id"]: r["name"] for r in mock_incidents()}
        with conn.cursor() as cur:
            cur.execute(
                "SELECT count(*), min(fall_prob), max(fall_prob), bool_and(predicted_fall = (fall_prob >= 0.58)) "
                "FROM shadow_mock.shadow_predictions WHERE skip_reason IS NULL"
            )
            n, lo, hi, consistent = cur.fetchone()
            cur.execute("SELECT DISTINCT incident_id::text FROM shadow_mock.shadow_predictions WHERE skip_reason IS NULL")
            written = {names[r[0]] for r in cur.fetchall()}
            cur.execute(
                "SELECT incident_id::text, skip_reason, fall_prob, predicted_fall FROM shadow_mock.shadow_predictions "
                "WHERE skip_reason IS NOT NULL AND model_version = 'test'"
            )
            skipped = {names[r[0]]: r[1:] for r in cur.fetchall()}
        assert n == 4 and 0.0 <= lo <= hi <= 1.0 and consistent
        assert written == {"fall_15fps", "sit_15fps"}
        assert {k: v[0] for k, v in skipped.items()} == {
            "fall_10fps": "LOW_FPS", "fall_5fps": "LOW_FPS", "fall_v1": "NO_Z", "empty": "NO_PERSON",
        }
        assert all(v[1:] == (None, None) for v in skipped.values())  # 건너뛴 행은 점수 없음
    finally:
        conn.close()
