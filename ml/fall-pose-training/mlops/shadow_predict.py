"""섀도 판정 k8s Job(ml-shadow): @champion 모델로 아직 판정하지 않은 낙상 사건의 클립을 판정해 shadow_predictions 에 씁니다
(#203 F-AI-03, infra/SPEC-ml-filter.md 3장, 명세 07장 4-9).

처리 순서
1. 모델과 기준값을 읽음: MLflow fall-filter@champion 의 원본 파일(device/<sha256>.onnx, 기기와 같은 바이트)과
   config/detection.yaml 의 shadow.record_threshold(common → profiles.<profile> 순으로 덮어씀)
2. 뷰 ml_shadow_incidents 에서 이 모델 버전으로 아직 판정하지 않은 FALL 사건을 고름
   (LYING_TO_FALL 은 넘어지는 장면이 없어 판정하지 않음, #772)
3. 사건의 클립을 모두 판정함. 클립은 낙상·누움을 감지한 카메라만 올림(합쳐진 다른 카메라는 클립 없음)
   형식 버전 2(관절 [x, y, z, 신뢰도])만 판정(#817). 버전 1은 z가 없어 학습 때와 입력이 다름
   15fps 클립만 판정. 10·5fps 클립은 늘려도 학습(15fps)과 움직임 간격이 달라 건너뜀
4. 프레임 시각 t(ms)로 15fps 격자에 가장 가까운 프레임을 골라 맞춤(기기에서 잰 시각이라 간격이 조금씩 다름)
5. 3초(45프레임) 창을 0.5초 간격으로 밀며 pose_features.extract_features → fall_logit → 시그모이드.
   클립 점수는 이어진 두 창이 함께 넘는 값 max_i min(p_i, p_i+1)(학습 평가·기기 상태 기계의 "2연속"과 같음).
   사건 점수는 판정한 클립 중 가장 높은 값(클립이 넘어진 때 앞 5초 + 뒤 5초라 넘어진 순간 위치는 모름, #785)
6. INSERT ... ON CONFLICT DO NOTHING 으로 씀(유일 조건: 사건·모델·버전). 다시 돌려도 결과가 같음
   판정하지 못한 사건도 skip_reason 과 함께 한 행 남김(fall_prob·predicted_fall 은 NULL, #875).
   그래서 같은 모델 버전으로는 다시 고르지 않음
7. 건너뛴 사건 수와 사유를 로그로 남김(사건 ID·좌표는 찍지 않음)

사용(ml 이미지 안, /app 에서):
  DB_URL=postgres://... python -m mlops.shadow_predict --config config/detection.yaml
연출 데이터로 시험(MLflow 없이, 모델 파일 직접):
  DB_URL=postgres://... python -m mlops.shadow_predict --config config/detection.yaml \
    --schema shadow_mock --onnx <모델 파일> --model-version local
연출 데이터 만들기와 시험은 mlops/shadow_mock/README.md 를 봅니다.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
import tempfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from pose_features import extract_features  # noqa: E402  (학습과 같은 전처리, 복사본을 만들지 않음 #774)

MODEL_NAME = "fall-filter"
ALIAS = "champion"
TARGET_FPS = 15.0
WINDOW_FRAMES = 45  # 15fps × 3초 (#805)
STEP_SEC = 0.5  # 학습 때 클립 평가의 슬라이딩 간격(train_edge_models.build_val_clip_windows)
LANDMARKS = 33
MIN_FPS = 11.0  # 15fps 단계만 판정. 실제 폰은 15fps로 두어도 12~13으로 재짐(12/18 운영 클립). 10·5fps 단계는 건너뜀
BATCH_LIMIT = 500


# 건너뛴 사유(shadow_predictions.skip_reason, 명세 07장 4-9 사유 값 표, #875)
NO_CLIP = "NO_CLIP"  # 사건에 클립이 없음
NO_Z = "NO_Z"  # 형식 버전 1(관절에 z 없음)
LOW_FPS = "LOW_FPS"  # 잰 fps가 11 미만인 클립(10·5fps 단계). 늘려서 판정하지 않음
NO_FRAMES = "NO_FRAMES"  # 프레임이 비어 있음
BAD_SHAPE = "BAD_SHAPE"  # 관절 수·값 개수가 계약과 다름
TOO_SHORT = "TOO_SHORT"  # 3초(45프레임) 이하라 2연속 판정에 창이 모자람
NO_PERSON = "NO_PERSON"  # 모든 프레임에 사람이 없음


@dataclass(frozen=True)
class Skip:
    reason: str  # 위 사유 값 중 하나


def clip_to_array(clip: dict) -> np.ndarray | Skip:
    """클립 프레임 → 15fps 격자의 (T, 33, 4) [x, y, z, 신뢰도]."""
    if int(clip.get("schema_version") or 1) < 2:
        return Skip(NO_Z)
    if float(clip.get("fps") or 0) < MIN_FPS:
        return Skip(LOW_FPS)
    frames = sorted(clip.get("frames") or [], key=lambda f: f["t"])
    if not frames:
        return Skip(NO_FRAMES)
    ts = np.array([f["t"] for f in frames], dtype=np.float64)
    lm = np.array([f["lm"] for f in frames], dtype=np.float32)
    if lm.ndim != 3 or lm.shape[1:] != (LANDMARKS, 4):
        return Skip(BAD_SHAPE)
    grid = np.arange(0.0, ts[-1] + 1e-6, 1000.0 / TARGET_FPS)
    idx = np.clip(np.searchsorted(ts, grid), 1, len(ts) - 1) if len(ts) > 1 else np.zeros(len(grid), dtype=np.int64)
    if len(ts) > 1:
        nearer_left = (grid - ts[idx - 1]) <= (ts[idx] - grid)
        idx = np.where(nearer_left, idx - 1, idx)
    arr = lm[idx]
    if len(arr) <= WINDOW_FRAMES:  # 2연속 판정에 창이 2개 이상 필요
        return Skip(TOO_SHORT)
    if not (arr[:, :, 3] > 0.05).any():
        return Skip(NO_PERSON)
    return arr


def window_starts(n: int) -> list[int]:
    step = TARGET_FPS * STEP_SEC
    starts = sorted({int(round(k * step)) for k in range(int((n - WINDOW_FRAMES) / step) + 1)})
    if starts[-1] != n - WINDOW_FRAMES:
        starts.append(n - WINDOW_FRAMES)
    return starts


class Scorer:
    def __init__(self, onnx_bytes: bytes):
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        self.sess = ort.InferenceSession(onnx_bytes, sess_options=opts, providers=["CPUExecutionProvider"])
        self.input = self.sess.get_inputs()[0].name
        names = [o.name for o in self.sess.get_outputs()]
        self.output = "fall_logit" if "fall_logit" in names else names[0]

    def window_probs(self, arr: np.ndarray) -> np.ndarray:
        probs = []
        for s in window_starts(len(arr)):
            feats = extract_features(arr[s:s + WINDOW_FRAMES])[None]  # (1, 45, 110)
            logit = float(np.asarray(self.sess.run([self.output], {self.input: feats})[0]).reshape(-1)[0])
            probs.append(1.0 / (1.0 + np.exp(-logit)))
        return np.array(probs)

    def clip_prob(self, arr: np.ndarray) -> float:
        """이어진 두 창이 함께 넘는 가장 높은 값: max_i min(p_i, p_i+1)."""
        p = self.window_probs(arr)
        return float(np.minimum(p[:-1], p[1:]).max())


def predict_incident(scorer: Scorer, clips: list[dict]) -> float | Skip:
    """판정한 클립 중 가장 높은 점수. 판정한 클립이 없으면 첫 클립의 건너뛴 이유."""
    if not clips:
        return Skip(NO_CLIP)
    arrays = [clip_to_array(c) for c in clips]
    probs = [scorer.clip_prob(a) for a in arrays if not isinstance(a, Skip)]
    return max(probs) if probs else arrays[0]


def record_threshold(config_path: Path) -> float:
    import yaml

    doc = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    shadow = dict((doc.get("common") or {}).get("shadow") or {})
    shadow.update(((doc.get("profiles") or {}).get(doc.get("profile")) or {}).get("shadow") or {})
    return float(shadow["record_threshold"])


def load_champion() -> tuple[bytes, str]:
    """@champion 의 원본 파일(기기와 같은 바이트)과 버전."""
    from mlflow import MlflowClient

    client = MlflowClient()
    mv = client.get_model_version_by_alias(MODEL_NAME, ALIAS)
    sha = mv.tags["model_sha256"]
    with tempfile.TemporaryDirectory() as d:
        data = Path(client.download_artifacts(mv.run_id, f"device/{sha}.onnx", d)).read_bytes()
    if hashlib.sha256(data).hexdigest() != sha:
        raise SystemExit(f"v{mv.version} 원본 파일 해시가 태그 model_sha256 과 다름")
    return data, str(mv.version)


def run(conn, scorer: Scorer, model_version: str, threshold: float, schema: str = "public") -> Counter:
    from psycopg2 import sql

    s = sql.Identifier(schema)
    select = sql.SQL(
        "SELECT i.incident_id, i.clips FROM {s}.ml_shadow_incidents i "
        "WHERE i.start_type = 'FALL' AND NOT EXISTS ("
        " SELECT 1 FROM {s}.shadow_predictions p"
        " WHERE p.incident_id = i.incident_id AND p.model_name = %s AND p.model_version = %s) "
        "ORDER BY i.detected_at LIMIT %s"
    ).format(s=s)
    insert = sql.SQL(
        "INSERT INTO {s}.shadow_predictions"
        " (incident_id, model_name, model_version, fall_prob, predicted_fall, skip_reason, predicted_at) "
        "VALUES (%s, %s, %s, %s, %s, %s, now()) ON CONFLICT (incident_id, model_name, model_version) DO NOTHING"
    ).format(s=s)
    counts: Counter = Counter()
    with conn, conn.cursor() as cur:
        cur.execute(select, (MODEL_NAME, model_version, BATCH_LIMIT))
        rows = cur.fetchall()
        counts["고른 사건"] = len(rows)
        for incident_id, clips in rows:
            result = predict_incident(scorer, clips or [])
            if isinstance(result, Skip):
                cur.execute(insert, (incident_id, MODEL_NAME, model_version, None, None, result.reason))
                counts[f"건너뜀: {result.reason}"] += cur.rowcount
                continue
            cur.execute(insert, (incident_id, MODEL_NAME, model_version, result, result >= threshold, None))
            counts["씀"] += cur.rowcount
    return counts


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--config", required=True, type=Path, help="config/detection.yaml (ml 이미지 안 /app/config/detection.yaml)")
    p.add_argument("--schema", default="public", help="뷰·표가 있는 스키마. 연출 데이터는 shadow_mock")
    p.add_argument("--onnx", type=Path, help="MLflow 대신 이 모델 파일을 씀(연출 데이터 시험용)")
    p.add_argument("--model-version", help="--onnx 와 함께. shadow_predictions.model_version 에 쓸 값")
    a = p.parse_args()

    if a.onnx:
        if not a.model_version:
            raise SystemExit("--onnx 에는 --model-version 이 필요함")
        data, version = a.onnx.read_bytes(), a.model_version
    else:
        data, version = load_champion()
    threshold = record_threshold(a.config)

    import psycopg2

    conn = psycopg2.connect(os.environ["DB_URL"])
    try:
        counts = run(conn, Scorer(data), version, threshold, a.schema)
    finally:
        conn.close()
    print(f"{MODEL_NAME} v{version}, 기준 {threshold}: " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())))


if __name__ == "__main__":
    main()
