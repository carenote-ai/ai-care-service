"""재학습 Job(mlops.train)이 MLflow 에서 받는 입력 두 가지를 한 번 올립니다(#202).

  pack     AI Hub 묶음(mlops.aihub_pack 결과)을 실험 fall-filter-data 의 run(태그 kind=aihub-pack)에 aihub_pack.npz 로
  weights  @champion 의 학습 결과(.pt)를 safetensors 로 바꿔 champion run 에 torch/model.safetensors 로.
           champion 의 기기 모델(device/<sha>.onnx)과 출력이 같은지 먼저 확인하고, 다르면 올리지 않음

다시 실행해도 같은 결과입니다(같은 해시의 묶음이 있으면 건너뜀, 가중치는 같은 경로에 덮어씀).
사용(ml/fall-pose-training 에서, MLflow 에 닿는 곳. 예: kubectl -n ml port-forward svc/mlflow 5000:5000):
  MLFLOW_TRACKING_URI=http://localhost:5000 python -m mlops.upload_train_inputs pack aihub_pack.npz
  MLFLOW_TRACKING_URI=http://localhost:5000 python -m mlops.upload_train_inputs weights models_fps/15/depthwise_mstcn.pt
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import tempfile
from pathlib import Path

import numpy as np

from mlops.train import DATA_EXPERIMENT, PACK_FILE, TORCH_FILE, OnnxScorer, download, load_torch_model, save_weights
from mlops.shadow_predict import ALIAS, MODEL_NAME, WINDOW_FRAMES


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def upload_pack(client, path: Path) -> None:
    import mlflow

    sha = sha256_file(path)
    exp = client.get_experiment_by_name(DATA_EXPERIMENT)
    if exp and client.search_runs([exp.experiment_id], f"tags.kind = 'aihub-pack' and tags.sha256 = '{sha}'"):
        print(f"이미 있음: {DATA_EXPERIMENT} aihub-pack sha256={sha[:12]}")
        return
    with np.load(path) as z:
        meta = json.loads(str(z["meta"]))
        shapes = {k: list(z[k].shape) for k in z.files if k != "meta"}
    mlflow.set_experiment(DATA_EXPERIMENT)
    with mlflow.start_run(run_name="aihub-pack") as run, tempfile.TemporaryDirectory() as d:
        mlflow.set_tags({"kind": "aihub-pack", "sha256": sha})
        mlflow.log_params({**meta, "shapes": json.dumps(shapes), "bytes": path.stat().st_size})
        shutil.copyfile(path, Path(d) / PACK_FILE)  # train 이 받는 이름으로
        mlflow.log_artifact(str(Path(d) / PACK_FILE))
    print(f"올림: {DATA_EXPERIMENT} run {run.info.run_id[:8]} sha256={sha[:12]} {shapes}")


def upload_weights(client, pt: Path) -> None:
    import torch
    from edge_models import build_model

    ck = torch.load(pt, map_location="cpu", weights_only=True)
    m = build_model(ck["model_name"], window_frames=int(ck["window_frames"]))
    m.load_state_dict(ck["state_dict"])
    blob = save_weights(m, ck["model_name"], int(ck["window_frames"]))
    model, _ = load_torch_model(blob)  # train 이 읽는 방식 그대로 다시 읽어 확인

    mv = client.get_model_version_by_alias(MODEL_NAME, ALIAS)
    scorer = OnnxScorer(download(client, mv.run_id, f"device/{mv.tags['model_sha256']}.onnx"))
    X = np.random.default_rng(0).standard_normal((50, WINDOW_FRAMES, 110)).astype(np.float32)
    with torch.no_grad():
        ref = 1.0 / (1.0 + np.exp(-model.eval()(torch.from_numpy(X))[0].numpy()))
    diff = float(np.abs(scorer.probs(X) - ref).max())
    if diff > 1e-4:
        raise SystemExit(f"champion v{mv.version} 기기 모델과 출력이 다름(최대 차이 {diff}). 올리지 않음")
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / Path(TORCH_FILE).name).write_bytes(blob)
        client.log_artifact(mv.run_id, str(Path(d) / Path(TORCH_FILE).name), str(Path(TORCH_FILE).parent))
    print(f"올림: champion v{mv.version} run {mv.run_id[:8]} {TORCH_FILE} (기기 모델과 최대 차이 {diff:.1e})")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("what", choices=["pack", "weights"])
    p.add_argument("path", type=Path)
    a = p.parse_args()
    from mlflow import MlflowClient

    (upload_pack if a.what == "pack" else upload_weights)(MlflowClient(), a.path)


if __name__ == "__main__":
    main()
