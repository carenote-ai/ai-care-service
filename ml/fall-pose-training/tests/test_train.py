"""재학습 Job(mlops.train) 시험. DB·MLflow 끝까지 시험은 SHADOW_TEST_DB_URL 과 champion 파일(TRAIN_TEST_*)이 있을 때만."""
from __future__ import annotations

import io
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from mlops import train as tr  # noqa: E402
from mlops.shadow_mock.make_mock import make_clip  # noqa: E402
from mlops.shadow_predict import clip_to_array  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
S = tr.Settings(interval_day=7, min_train=20, min_per_label=5, min_eval_per_label=10, max_miss=0.05, threshold=0.58, clip_before_sec=5)
DAY = 86_400_000


def inc(n: int, fall: bool, key: str = "r") -> tr.Incident:
    return tr.Incident(f"id-{n}", key, "REAL_FALL" if fall else "FALSE_ALARM", 0.8)


def test_decide_interval_new_labels_and_counts():
    incs = [inc(k, k % 2 == 0) for k in range(30)]
    last = tr.LastRun(end_ms=0, incident_ids=frozenset(i.incident_id for i in incs))
    assert tr.decide(6 * DAY, last, incs, S, force=False) == (False, "주기 전")
    assert tr.decide(8 * DAY, last, incs, S, force=False) == (False, "새 라벨 없음")
    assert tr.decide(8 * DAY, last, incs + [inc(99, True)], S, force=False) == (True, "학습")
    # 클러스터가 꺼져 있다 켜져도 마지막 학습 시각만 보므로 첫 실행에서 따라잡음
    assert tr.decide(30 * DAY, last, incs + [inc(99, True)], S, force=False)[0]
    assert tr.decide(0, None, incs, S, force=False) == (True, "학습")
    # 건수 기준은 --force 여도 봄
    few = [inc(k, True) for k in range(25)] + [inc(100, False)]
    assert tr.decide(0, None, few, S, force=True) == (False, "라벨 부족")
    assert tr.decide(0, None, incs[:10], S, force=True) == (False, "라벨 부족")
    assert tr.decide(1, last, incs, S, force=True) == (True, "학습")


def test_eval_split_is_by_recipient_and_fixed():
    keys = [f"key-{k}" for k in range(200)]
    picked = [k for k in keys if tr.is_eval(k)]
    assert 20 <= len(picked) <= 60  # 약 20%
    assert picked == [k for k in keys if tr.is_eval(k)]  # 다시 돌려도 같음
    incs = [inc(n, n % 2 == 0, key=keys[n % 50]) for n in range(400)]
    train_keys = {i.recipient_key for i in incs if not tr.is_eval(i.recipient_key)}
    eval_keys = {i.recipient_key for i in incs if tr.is_eval(i.recipient_key)}
    assert eval_keys and not train_keys & eval_keys


def test_incident_windows_labels():
    fall = clip_to_array(make_clip("fall", 15, seed=1))
    xs, ys = tr.incident_windows(fall, True, 5)
    assert 1 in ys and 0 in ys
    assert xs[0].shape == (45, 110)
    # 넘어진 때(75번째 프레임)를 품은 창만 1, 그 전에 끝나는 창만 0
    starts = [st for st in tr.window_starts(len(fall)) if st <= 75 < st + 45 or st + 45 <= 75]
    assert len(ys) == len(starts)
    _, ys_sit = tr.incident_windows(clip_to_array(make_clip("sit", 15, seed=2)), False, 5)
    assert ys_sit and set(ys_sit) == {0}


def scores(miss: int, n_fall: int, n_neg: int) -> tuple[np.ndarray, np.ndarray]:
    y = np.array([True] * n_fall + [False] * n_neg)
    sc = np.where(y, 0.9, 0.1)
    sc[:miss] = 0.1
    return y, sc


def test_gate():
    ay, a_champ = scores(2, 100, 100)
    ey, e_champ = scores(0, 12, 12)
    ok = tr.gate(S, ay, a_champ, a_champ.copy(), ey, e_champ, e_champ.copy())
    assert ok.passed and ok.reasons == ()
    assert ok.metrics["aihub_candidate_dangerous_miss_rate"] == pytest.approx(0.02)
    # champion 보다 나쁨
    _, a_worse = scores(3, 100, 100)
    assert not tr.gate(S, ay, a_champ, a_worse, ey, e_champ, e_champ).passed
    # 기준 5% 초과(champion 도 나빠도 실패)
    _, a_bad = scores(10, 100, 100)
    r = tr.gate(S, ay, a_bad, a_bad, ey, e_champ, e_champ)
    assert not r.passed and any("기준" in x for x in r.reasons)
    # 실제 사건 평가 건수 부족
    ey_small, e_small = scores(0, 3, 12)
    r = tr.gate(S, ay, a_champ, a_champ, ey_small, e_small, e_small)
    assert not r.passed and any("평가 건수 부족" in x for x in r.reasons)
    # 실제 사건 평가가 비어도 오류 없이 실패
    r = tr.gate(S, ay, a_champ, a_champ, np.array([], dtype=bool), np.array([]), np.array([]))
    assert not r.passed


def test_weights_round_trip_and_reject_pickle():
    from edge_models import build_model

    m = build_model("depthwise_mstcn", window_frames=45).eval()
    model, meta = tr.load_torch_model(tr.save_weights(m, "depthwise_mstcn", 45))
    assert meta == {"model_name": "depthwise_mstcn", "window_frames": 45}
    X = torch.randn(2, 45, 110)
    with torch.no_grad():
        assert torch.allclose(model.eval()(X)[0], m(X)[0])
    # pickle 파일(torch.save)은 받지 않음
    buf = io.BytesIO()
    torch.save({"model_name": "depthwise_mstcn", "window_frames": 45, "state_dict": m.state_dict()}, buf)
    with pytest.raises(Exception):
        tr.load_torch_model(buf.getvalue())


def test_export_onnx_matches_torch():
    from edge_models import build_model

    m = build_model("depthwise_mstcn", window_frames=45).eval()
    X = np.random.default_rng(0).standard_normal((4, 45, 110)).astype(np.float32)
    assert tr.check_onnx_matches(m, tr.export_onnx(m), X) < 1e-4


DB_URL = os.environ.get("SHADOW_TEST_DB_URL")
PT = os.environ.get("TRAIN_TEST_PT")  # champion 가중치(.pt)
ONNX = os.environ.get("TRAIN_TEST_ONNX")  # champion 기기 모델(.onnx)
PACK = os.environ.get("TRAIN_TEST_PACK")  # mlops.aihub_pack 결과


@pytest.mark.skipif(not (DB_URL and PT and ONNX and PACK), reason="SHADOW_TEST_DB_URL·TRAIN_TEST_PT·TRAIN_TEST_ONNX·TRAIN_TEST_PACK 필요")
def test_end_to_end_on_mock(tmp_path):
    import hashlib
    import json

    import mlflow
    import psycopg2
    from mlflow import MlflowClient

    from mlops.shadow_mock.make_mock import load

    conn = psycopg2.connect(DB_URL)
    try:
        load(conn, train_extra=130)  # 대상자 10명 중 평가 대상자 2명 → 라벨마다 10건 이상
    finally:
        conn.close()

    uri = f"sqlite:///{tmp_path / 'mlflow.db'}"
    env = {**os.environ, "MLFLOW_TRACKING_URI": uri, "DB_URL": DB_URL, "MLFLOW_DISABLE_AGENT_HINT": "1", "GIT_PYTHON_REFRESH": "quiet"}
    mlflow.set_tracking_uri(uri)
    client = MlflowClient()
    for name in ("fall-filter-v1", "fall-filter-data", "fall-filter-train"):  # 아티팩트가 작업 폴더(./mlruns)에 쌓이지 않게
        client.create_experiment(name, artifact_location=(tmp_path / "artifacts" / name).as_uri())
    # champion v1: 운영과 같은 모양(device/<sha>.onnx + torch/model.pt, 태그 model_sha256)
    onnx = Path(ONNX).read_bytes()
    sha = hashlib.sha256(onnx).hexdigest()
    ck = torch.load(PT, map_location="cpu", weights_only=True)  # 로컬 학습 결과(.pt)를 운영과 같은 safetensors 로 바꿈
    mlflow.set_experiment("fall-filter-v1")
    with mlflow.start_run() as run:
        d = tmp_path / "v1"
        (d / "device").mkdir(parents=True)
        (d / "device" / f"{sha}.onnx").write_bytes(onnx)
        (d / "torch").mkdir()
        from edge_models import build_model

        m = build_model(ck["model_name"], window_frames=ck["window_frames"])
        m.load_state_dict(ck["state_dict"])
        (d / "torch" / "model.safetensors").write_bytes(tr.save_weights(m, ck["model_name"], ck["window_frames"]))
        mlflow.log_artifacts(str(d))
    client.create_registered_model("fall-filter")
    v1 = client.create_model_version("fall-filter", f"runs:/{run.info.run_id}/device", run.info.run_id, tags={"model_sha256": sha})
    client.set_registered_model_alias("fall-filter", "champion", v1.version)
    # AI Hub 묶음: 시험 시간을 줄이려고 게이트 클립 300개만
    z = np.load(PACK)
    gc = z["gate_clip"][:300]
    small = tmp_path / "aihub_pack.npz"
    np.savez(small, gate_X=z["gate_X"][: gc[-1, 1]], gate_clip=gc, replay_X=z["replay_X"][:1000], replay_y=z["replay_y"][:1000], meta=z["meta"])
    mlflow.set_experiment("fall-filter-data")
    with mlflow.start_run():
        mlflow.set_tag("kind", "aihub-pack")
        mlflow.log_artifact(str(small))

    cmd = [sys.executable, "-m", "mlops.train", "--config", str(ROOT.parent.parent / "config" / "detection.yaml"), "--schema", "shadow_mock"]
    first = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True)
    assert first.returncode == 0, first.stderr[-2000:]
    runs = client.search_runs([client.get_experiment_by_name("fall-filter-train").experiment_id], "tags.status = 'trained'")
    assert len(runs) == 1
    r = runs[0]
    for k in ("aihub_candidate_dangerous_miss_rate", "aihub_champion_dangerous_miss_rate", "n_REAL_FALL", "n_FALSE_ALARM",
              "rule_dangerous_miss_rate", "onnx_parity_max_abs"):
        assert k in r.data.metrics, k
    v2 = client.get_model_version("fall-filter", "2")
    assert v2.tags["model_sha256"] and v2.tags["gate"] in ("pass", "fail")
    champion = str(client.get_model_version_by_alias("fall-filter", "champion").version)
    assert champion == ("2" if v2.tags["gate"] == "pass" else "1")
    ids = json.loads(Path(client.download_artifacts(r.info.run_id, "incident_ids.json", str(tmp_path))).read_text())
    assert len(ids) == r.data.metrics["n_REAL_FALL"] + r.data.metrics["n_FALSE_ALARM"]

    # 바로 다시 돌리면 주기 전이라 학습하지 않음
    second = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True)
    assert second.returncode == 0 and "주기 전" in second.stdout
    assert len(client.search_model_versions("name = 'fall-filter'")) == 2
