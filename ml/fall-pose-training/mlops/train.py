"""재학습·교체 게이트 k8s Job(ml-train): 라벨이 쌓이면 @champion 에서 이어 학습하고, 게이트를 넘은 모델만 @champion 으로 올립니다
(#202 F-AI-02, infra/SPEC-ml-filter.md 3장).

처리 순서
1. 설정: config/detection.yaml 의 ai.*·shadow.record_threshold·fall.clip_before_sec(common → profiles.<profile>)
2. 학습용 뷰 ml_training_incidents 에서 FALL 사건(LYING_TO_FALL 제외)의 라벨(REAL_FALL·FALSE_ALARM)과 클립을 읽음.
   클립은 섀도 판정과 같은 clip_to_array 로 15fps 격자에 맞춤. 판정할 수 없는 클립(v1·낮은 fps 등)만 있는 사건은 뺌
3. 학습할지 정함: 마지막 학습 run 뒤 ai.retrain_interval_day 가 지났고, 그 run 에 남긴 사건 ID 에 없는 새 라벨이 있어야 함.
   특정 시각에 묶지 않아 클러스터가 꺼져 있던 동안 지난 주기는 다시 켜진 뒤 첫 실행에서 따라잡음. --force 는 주기·새 라벨 검사만 건너뜀
   라벨이 ai.min_train_samples 보다 적거나 어느 라벨이든 ai.min_samples_per_label 보다 적으면 학습하지 않고 이유를 run 으로 남김
4. 평가 세트: 대상자 가명 ID(recipient_key) 해시로 대상자의 20%를 고정해 평가에만 씀. 같은 대상자는 학습·평가 한쪽에만 들어감
5. 이어 학습: @champion run 의 torch/model.safetensors(가중치만, pickle 아님)에서 시작. 사건 클립 창과
   AI Hub 되풀이 창(MLflow 실험 fall-filter-data 의 aihub_pack.npz)을 섞어 몇 epoch 만 학습
6. 게이트: 같은 평가 세트에서 @champion 과 새 모델을 함께 잼(판정은 섀도 판정과 같은 2연속 창 점수, 기준 record_threshold)
   - AI Hub 검증 클립(2,272)의 위험한 놓침 비율 ≤ ai.max_dangerous_miss_rate, 그리고 @champion 보다 나쁘지 않음
   - 실제 사건 평가 세트의 라벨마다 ai.min_eval_per_label 건 이상
   - 실제 사건 평가 세트의 위험한 놓침 비율 ≤ ai.max_dangerous_miss_rate, 그리고 @champion 보다 나쁘지 않음
7. 기록: 새 모델을 fall-filter 새 버전으로 등록(기기와 같은 모양의 ONNX device/<sha256>.onnx, 가중치 torch/model.safetensors).
   게이트를 모두 넘을 때만 @champion 을 옮김. 건수·라벨별 건수·지표·규칙 점수 비교·게이트 결과는 run 에 남김

사용(ml 이미지 안, /app 에서):
  DB_URL=postgres://... MLFLOW_TRACKING_URI=http://mlflow:5000 python -m mlops.train --config config/detection.yaml
연출 데이터로 시험: mlops/shadow_mock/README.md 의 "재학습 Job" 절
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from pose_features import extract_features  # noqa: E402  (학습·기기와 같은 전처리)

from mlops.shadow_predict import ALIAS, MODEL_NAME, WINDOW_FRAMES, Skip, clip_to_array, window_starts  # noqa: E402

EXPERIMENT = "fall-filter-train"
DATA_EXPERIMENT = "fall-filter-data"
PACK_FILE = "aihub_pack.npz"
TORCH_FILE = "torch/model.safetensors"
EVAL_SHARE = 5  # 대상자 해시 % 5 == 0 → 평가(20%)
EPOCHS = 3
LR = 1e-4
BATCH = 128
SEED = 42
FPS = 15


@dataclass(frozen=True)
class Settings:
    interval_day: float
    min_train: int
    min_per_label: int
    min_eval_per_label: int
    max_miss: float
    threshold: float
    clip_before_sec: float


def load_settings(config_path: Path) -> Settings:
    import yaml

    doc = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    prof = (doc.get("profiles") or {}).get(doc.get("profile")) or {}

    def merged(key: str) -> dict:
        d = dict((doc.get("common") or {}).get(key) or {})
        d.update(prof.get(key) or {})
        return d

    ai, shadow, fall = merged("ai"), merged("shadow"), merged("fall")
    return Settings(
        interval_day=float(ai["retrain_interval_day"]),
        min_train=int(ai["min_train_samples"]),
        min_per_label=int(ai["min_samples_per_label"]),
        min_eval_per_label=int(ai["min_eval_per_label"]),
        max_miss=float(ai["max_dangerous_miss_rate"]),
        threshold=float(shadow["record_threshold"]),
        clip_before_sec=float(fall["clip_before_sec"]),
    )


@dataclass
class Incident:
    incident_id: str
    recipient_key: str
    label: str  # REAL_FALL | FALSE_ALARM
    score: float | None  # 규칙 기반 의심 점수
    arrays: list[np.ndarray] = field(default_factory=list)  # 판정할 수 있는 클립(15fps 격자)

    @property
    def is_fall(self) -> bool:
        return self.label == "REAL_FALL"


def fetch(conn, schema: str = "public") -> list[Incident]:
    from psycopg2 import sql

    q = sql.SQL(
        "SELECT incident_id::text, recipient_key, label, score, clips FROM {s}.ml_training_incidents "
        "WHERE start_type = 'FALL' AND label IN ('REAL_FALL', 'FALSE_ALARM') ORDER BY incident_id"
    ).format(s=sql.Identifier(schema))
    out = []
    with conn, conn.cursor() as cur:
        cur.execute(q)
        for iid, key, label, score, clips in cur.fetchall():
            arrays = [a for a in (clip_to_array(c) for c in clips or []) if not isinstance(a, Skip)]
            if arrays:
                out.append(Incident(iid, key, label, None if score is None else float(score), arrays))
    return out


def is_eval(recipient_key: str) -> bool:
    return int(hashlib.sha256(recipient_key.encode()).hexdigest()[:8], 16) % EVAL_SHARE == 0


def label_counts(incs: list[Incident]) -> dict[str, int]:
    return {"REAL_FALL": sum(i.is_fall for i in incs), "FALSE_ALARM": sum(not i.is_fall for i in incs)}


@dataclass(frozen=True)
class LastRun:
    end_ms: int
    incident_ids: frozenset[str]


def decide(now_ms: int, last: LastRun | None, incs: list[Incident], s: Settings, force: bool) -> tuple[bool, str]:
    """학습할지와 이유. 주기·새 라벨은 --force 로 건너뛰고, 건수 기준은 늘 봄."""
    if not force and last is not None:
        if now_ms - last.end_ms < s.interval_day * 86_400_000:
            return False, "주기 전"
        if not {i.incident_id for i in incs} - last.incident_ids:
            return False, "새 라벨 없음"
    c = label_counts(incs)
    if sum(c.values()) < s.min_train or min(c.values()) < s.min_per_label:
        return False, "라벨 부족"
    return True, "학습"


def incident_windows(arr: np.ndarray, is_fall: bool, clip_before_sec: float) -> tuple[list[np.ndarray], list[int]]:
    """학습 창. 오탐 사건은 모든 창이 0. 실제 낙상은 넘어진 때(클립 시작 + clip_before_sec)를 품은 창이 1,
    그 전에 끝나는 창이 0(낙상 전 정상 동작). 넘어진 뒤 누워 있는 창은 어느 쪽인지 모호해 쓰지 않음."""
    d = int(round(clip_before_sec * FPS))
    xs, ys = [], []
    for st in window_starts(len(arr)):
        if not is_fall:
            y = 0
        elif st <= d < st + WINDOW_FRAMES:
            y = 1
        elif st + WINDOW_FRAMES <= d:
            y = 0
        else:
            continue
        xs.append(extract_features(arr[st:st + WINDOW_FRAMES]))
        ys.append(y)
    return xs, ys


# ---- 판정(섀도 판정과 같은 2연속 점수) ----

class OnnxScorer:
    def __init__(self, onnx_bytes: bytes):
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        self.sess = ort.InferenceSession(onnx_bytes, sess_options=opts, providers=["CPUExecutionProvider"])
        self.input = self.sess.get_inputs()[0].name

    def probs(self, X: np.ndarray) -> np.ndarray:
        out = np.empty(len(X), dtype=np.float64)
        for k in range(len(X)):  # 기기 모델은 배치 1 고정
            logit = float(np.asarray(self.sess.run(["fall_logit"], {self.input: X[k:k + 1].astype(np.float32)})[0]).reshape(-1)[0])
            out[k] = 1.0 / (1.0 + np.exp(-logit))
        return out


def two_consecutive(p: np.ndarray) -> float:
    return float(np.minimum(p[:-1], p[1:]).max()) if len(p) > 1 else float(p.max())


def miss_rate(scores: np.ndarray, is_fall: np.ndarray, threshold: float) -> float | None:
    falls = is_fall.astype(bool)
    return float((scores[falls] < threshold).mean()) if falls.any() else None


def false_alarm_filtered(scores: np.ndarray, is_fall: np.ndarray, threshold: float) -> float | None:
    neg = ~is_fall.astype(bool)
    return float((scores[neg] < threshold).mean()) if neg.any() else None


def aihub_scores(scorer: OnnxScorer, gate_X: np.ndarray, gate_clip: np.ndarray) -> np.ndarray:
    p = scorer.probs(gate_X)
    return np.array([two_consecutive(p[i0:i1]) for i0, i1, _ in gate_clip])


def incident_scores(scorer: OnnxScorer, incs: list[Incident]) -> np.ndarray:
    out = []
    for inc in incs:
        best = 0.0
        for arr in inc.arrays:
            X = np.stack([extract_features(arr[st:st + WINDOW_FRAMES]) for st in window_starts(len(arr))])
            best = max(best, two_consecutive(scorer.probs(X)))
        out.append(best)
    return np.array(out)


@dataclass(frozen=True)
class GateResult:
    passed: bool
    reasons: tuple[str, ...]
    metrics: dict[str, float]


def gate(s: Settings, aihub_is_fall: np.ndarray, aihub_champ: np.ndarray, aihub_cand: np.ndarray,
         eval_is_fall: np.ndarray, eval_champ: np.ndarray, eval_cand: np.ndarray) -> GateResult:
    m: dict[str, float] = {}
    reasons = []
    for name, y, champ, cand in (("aihub", aihub_is_fall, aihub_champ, aihub_cand), ("real", eval_is_fall, eval_champ, eval_cand)):
        for who, sc in (("champion", champ), ("candidate", cand)):
            for metric, fn in (("dangerous_miss_rate", miss_rate), ("false_alarm_filtered_rate", false_alarm_filtered)):
                v = fn(sc, y, s.threshold) if len(sc) else None
                if v is not None:
                    m[f"{name}_{who}_{metric}"] = v
    n_fall, n_neg = int(eval_is_fall.sum()), int((~eval_is_fall.astype(bool)).sum())
    m["real_eval_REAL_FALL"], m["real_eval_FALSE_ALARM"] = n_fall, n_neg
    if min(n_fall, n_neg) < s.min_eval_per_label:
        reasons.append(f"평가 건수 부족(라벨마다 {s.min_eval_per_label}건 필요)")
    for name in ("aihub", "real"):
        cand, champ = m.get(f"{name}_candidate_dangerous_miss_rate"), m.get(f"{name}_champion_dangerous_miss_rate")
        if cand is None:
            if name == "aihub" or not reasons:
                reasons.append(f"{name} 위험한 놓침을 잴 실제 낙상이 없음")
            continue
        if cand > s.max_miss:
            reasons.append(f"{name} 위험한 놓침 {cand:.4f} > 기준 {s.max_miss}")
        if champ is not None and cand > champ:
            reasons.append(f"{name} 위험한 놓침 {cand:.4f} > champion {champ:.4f}")
    return GateResult(not reasons, tuple(reasons), m)


# ---- 학습 ----

def save_weights(model, model_name: str, window_frames: int) -> bytes:
    """safetensors(텐서와 문자열 메타데이터만, pickle 아님. F-AI-02 7번)."""
    from safetensors.torch import save

    meta = {"model_name": model_name, "window_frames": str(window_frames), "feature_dim": "110", "target_fps": str(FPS)}
    return save({k: v.contiguous() for k, v in model.state_dict().items()}, metadata=meta)


def load_torch_model(blob: bytes):
    """safetensors 가중치에서 모델을 만듦. 형식이 다르거나 칸이 맞지 않으면 실패함."""
    from edge_models import build_model
    from safetensors.torch import load

    state = load(blob)
    n = int.from_bytes(blob[:8], "little")
    meta = json.loads(blob[8:8 + n])["__metadata__"]
    model = build_model(meta["model_name"], window_frames=int(meta["window_frames"]))
    model.load_state_dict(state)  # strict: 칸이 하나라도 다르면 실패
    return model, {"model_name": meta["model_name"], "window_frames": int(meta["window_frames"])}


def finetune(model, X: np.ndarray, y: np.ndarray) -> None:
    import torch

    torch.manual_seed(SEED)
    rng = np.random.default_rng(SEED)
    opt = torch.optim.AdamW(model.parameters(), lr=LR)
    loss_fn = torch.nn.BCEWithLogitsLoss()
    model.train()
    for _ in range(EPOCHS):
        order = rng.permutation(len(X))
        for k in range(0, len(order), BATCH):
            idx = order[k:k + BATCH]
            if len(idx) < 2:  # BatchNorm 은 배치 2 이상
                continue
            logit, _ = model(torch.from_numpy(X[idx].astype(np.float32)))
            loss = loss_fn(logit, torch.from_numpy(y[idx].astype(np.float32)))
            opt.zero_grad()
            loss.backward()
            opt.step()
    model.eval()


def export_onnx(model) -> bytes:
    """기기·섀도 판정과 같은 모양: 입력 pose_features [1, 45, 110], 출력 fall_logit·type_logits."""
    import torch

    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "model.onnx"
        torch.onnx.export(model, (torch.zeros(1, WINDOW_FRAMES, 110),), str(path), input_names=["pose_features"],
                          output_names=["fall_logit", "type_logits"], opset_version=17, dynamo=False)
        return path.read_bytes()


def check_onnx_matches(model, onnx_bytes: bytes, X: np.ndarray) -> float:
    import torch

    scorer = OnnxScorer(onnx_bytes)
    with torch.no_grad():
        logits = model(torch.from_numpy(X.astype(np.float32)))[0].numpy()
    ref = 1.0 / (1.0 + np.exp(-logits))
    return float(np.abs(scorer.probs(X) - ref).max())


def build_train_set(train: list[Incident], replay_X: np.ndarray, replay_y: np.ndarray, clip_before_sec: float):
    xs, ys = [], []
    for inc in train:
        for arr in inc.arrays:
            x, y = incident_windows(arr, inc.is_fall, clip_before_sec)
            xs += x
            ys += y
    n_real = len(xs)
    if n_real:
        # 사건 창이 되풀이 창의 약 20% 가 되도록 반복(사건은 적고 AI Hub 는 많음)
        rep = max(1, len(replay_X) // (4 * n_real))
        X = np.concatenate([replay_X.astype(np.float32), np.tile(np.stack(xs), (rep, 1, 1))])
        y = np.concatenate([replay_y.astype(np.float32), np.tile(np.array(ys, dtype=np.float32), rep)])
    else:
        X, y = replay_X.astype(np.float32), replay_y.astype(np.float32)
    return X, y, n_real


# ---- MLflow ----

def last_trained(client) -> LastRun | None:
    exp = client.get_experiment_by_name(EXPERIMENT)
    if exp is None:
        return None
    runs = client.search_runs([exp.experiment_id], "tags.status = 'trained'", order_by=["attributes.start_time DESC"], max_results=1)
    if not runs:
        return None
    r = runs[0]
    with tempfile.TemporaryDirectory() as d:
        ids = json.loads(Path(client.download_artifacts(r.info.run_id, "incident_ids.json", d)).read_text())
    return LastRun(int(r.info.end_time or r.info.start_time), frozenset(ids))


def last_skip_same(client, reason: str, counts: dict[str, int]) -> bool:
    """같은 이유·같은 건수로 이미 남긴 건너뜀 run 이 마지막이면 다시 남기지 않음(매시 실행이 run 을 쌓지 않게)."""
    exp = client.get_experiment_by_name(EXPERIMENT)
    if exp is None:
        return False
    runs = client.search_runs([exp.experiment_id], "", order_by=["attributes.start_time DESC"], max_results=1)
    return bool(runs) and runs[0].data.tags.get("status") == "skipped" and runs[0].data.tags.get("reason") == reason \
        and runs[0].data.tags.get("counts") == json.dumps(counts, sort_keys=True)


def download(client, run_id: str, path: str) -> bytes:
    with tempfile.TemporaryDirectory() as d:
        return Path(client.download_artifacts(run_id, path, d)).read_bytes()


def load_pack(client) -> tuple[dict[str, np.ndarray], str]:
    exp = client.get_experiment_by_name(DATA_EXPERIMENT)
    runs = client.search_runs([exp.experiment_id], "tags.kind = 'aihub-pack'", order_by=["attributes.start_time DESC"], max_results=1) if exp else []
    if not runs:
        raise SystemExit(f"MLflow 실험 {DATA_EXPERIMENT} 에 aihub-pack run 이 없음(mlops/aihub_pack.py 로 만들어 올림)")
    blob = download(client, runs[0].info.run_id, PACK_FILE)
    with np.load(io.BytesIO(blob)) as z:
        return {k: z[k] for k in z.files}, runs[0].info.run_id


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--config", required=True, type=Path)
    p.add_argument("--schema", default="public", help="뷰가 있는 스키마. 연출 데이터는 shadow_mock")
    p.add_argument("--force", action="store_true", help="주기·새 라벨 검사를 건너뜀(수동 실행). 건수 기준은 그대로")
    a = p.parse_args()

    import mlflow
    import psycopg2
    from mlflow import MlflowClient

    s = load_settings(a.config)
    conn = psycopg2.connect(os.environ["DB_URL"])
    try:
        incs = fetch(conn, a.schema)
    finally:
        conn.close()
    client = MlflowClient()
    counts = label_counts(incs)
    go, reason = decide(int(time.time() * 1000), last_trained(client), incs, s, a.force)
    print(f"라벨 {counts}, 판단: {reason}")
    if not go:
        if reason == "라벨 부족" and not last_skip_same(client, reason, counts):
            mlflow.set_experiment(EXPERIMENT)
            with mlflow.start_run(run_name="skipped"):
                mlflow.set_tags({"status": "skipped", "reason": reason, "counts": json.dumps(counts, sort_keys=True)})
                mlflow.log_params({"min_train_samples": s.min_train, "min_samples_per_label": s.min_per_label})
                mlflow.log_metrics({f"n_{k}": v for k, v in counts.items()})
        return

    champ_mv = client.get_model_version_by_alias(MODEL_NAME, ALIAS)
    champ_onnx = download(client, champ_mv.run_id, f"device/{champ_mv.tags['model_sha256']}.onnx")
    try:
        model, ck = load_torch_model(download(client, champ_mv.run_id, TORCH_FILE))
    except Exception as e:  # noqa: BLE001  (가중치가 없거나 신뢰 목록 밖 타입)
        raise SystemExit(f"champion v{champ_mv.version} 의 {TORCH_FILE} 을 불러올 수 없음: {type(e).__name__}") from None
    pack, pack_run = load_pack(client)

    train = [i for i in incs if not is_eval(i.recipient_key)]
    evals = [i for i in incs if is_eval(i.recipient_key)]
    X, y, n_real_windows = build_train_set(train, pack["replay_X"], pack["replay_y"], s.clip_before_sec)
    finetune(model, X, y)
    cand_onnx = export_onnx(model)
    parity = check_onnx_matches(model, cand_onnx, pack["gate_X"][:32])
    if parity > 1e-4:
        raise SystemExit(f"ONNX 와 torch 출력 차이 {parity} 가 큼")

    champ_sc, cand_sc = OnnxScorer(champ_onnx), OnnxScorer(cand_onnx)
    aihub_y = pack["gate_clip"][:, 2]
    eval_y = np.array([i.is_fall for i in evals], dtype=bool)
    g = gate(s, aihub_y, aihub_scores(champ_sc, pack["gate_X"], pack["gate_clip"]), aihub_scores(cand_sc, pack["gate_X"], pack["gate_clip"]),
             eval_y, incident_scores(champ_sc, evals), incident_scores(cand_sc, evals))
    # 비교 기준: 규칙 기반. 뷰의 사건은 모두 규칙이 낙상으로 본 것이라 규칙의 위험한 놓침은 0, 오탐 거름은 0
    rule = {"rule_dangerous_miss_rate": 0.0, "rule_false_alarm_filtered_rate": 0.0}

    sha = hashlib.sha256(cand_onnx).hexdigest()
    mlflow.set_experiment(EXPERIMENT)
    with mlflow.start_run(run_name=f"from-v{champ_mv.version}") as run, tempfile.TemporaryDirectory() as d:
        mlflow.set_tags({"status": "trained", "gate": "pass" if g.passed else "fail", "gate_reasons": "; ".join(g.reasons) or "-",
                         "base_version": champ_mv.version, "aihub_pack_run": pack_run, "model_sha256": sha})
        mlflow.log_params({"epochs": EPOCHS, "lr": LR, "batch": BATCH, "seed": SEED, "threshold": s.threshold,
                           "max_dangerous_miss_rate": s.max_miss, "min_eval_per_label": s.min_eval_per_label,
                           "arch": ck["model_name"], "window_frames": ck["window_frames"]})
        mlflow.log_metrics({**g.metrics, **rule, "n_train_incidents": len(train), "n_eval_incidents": len(evals),
                            "n_train_real_windows": n_real_windows, "n_train_windows": len(X), "onnx_parity_max_abs": parity,
                            **{f"n_{k}": v for k, v in counts.items()},
                            **{f"n_train_{k}": v for k, v in label_counts(train).items()}})
        (Path(d) / "device").mkdir()
        (Path(d) / "device" / f"{sha}.onnx").write_bytes(cand_onnx)
        (Path(d) / "torch").mkdir()
        (Path(d) / TORCH_FILE).write_bytes(save_weights(model, ck["model_name"], ck["window_frames"]))
        (Path(d) / "incident_ids.json").write_text(json.dumps(sorted(i.incident_id for i in incs)))
        mlflow.log_artifacts(d)
        mv = client.create_model_version(MODEL_NAME, f"runs:/{run.info.run_id}/device", run.info.run_id,
                                         tags={"model_sha256": sha, "gate": "pass" if g.passed else "fail", "base_version": champ_mv.version})
    if g.passed:
        client.set_registered_model_alias(MODEL_NAME, ALIAS, mv.version)
    print(f"v{mv.version} 등록, 게이트 {'통과 → @champion' if g.passed else '실패'}: {'; '.join(g.reasons) or '-'}")


if __name__ == "__main__":
    main()
