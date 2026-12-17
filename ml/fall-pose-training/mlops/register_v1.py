"""감지 앱용 15fps 낙상 모델 파일을 MLflow 모델 레지스트리에 v1(@champion)으로 한 번 등록합니다(#774·#805, MLOps 흐름 1단계).

사용(ml 이미지 안, /app 에서):
  python -m mlops.register_v1 --onnx <파일> --sha256 <파일의 SHA-256> --git-sha <커밋>

- 파일 SHA-256 이 --sha256 과 다르면 멈춥니다(전달받은 파일과 같은 것만 등록).
- 원본 파일을 바이트 그대로 device/<sha256>.onnx 로 함께 남깁니다. MLflow onnx 형식은 다시 저장하며 바이트(해시)가 바뀌어,
  기기 배포(deploy_champion)는 이 원본을 씁니다. 버전 태그 model_sha256 이 이 원본의 해시입니다.
- 같은 SHA-256 으로 등록된 버전이 이미 있으면 새로 만들지 않고 @champion 만 맞춥니다(다시 실행해도 같은 결과).
- 학습 지표는 reports/fps_experiment_results.json 의 15fps·45프레임 행(학습 때 검증셋)입니다. 현장 라벨 평가는 평가 Job 이 따로 기록합니다.
"""
import argparse
import hashlib
import json
import tempfile
from pathlib import Path

import mlflow
import onnx
from mlflow import MlflowClient

MODEL_NAME = "fall-filter"
ALIAS = "champion"
TARGET_FPS = 15.0
WINDOW_FRAMES = 45
REPORT = Path(__file__).resolve().parent.parent / "reports" / "fps_experiment_results.json"


def train_metrics() -> dict:
    rows = json.loads(REPORT.read_text())["native_fps_results"]
    row = next(r for r in rows if r["model"] == "depthwise_mstcn" and r["target_fps"] == TARGET_FPS)
    if row["window_frames"] != WINDOW_FRAMES:
        raise SystemExit(f"보고서의 창 길이 {row['window_frames']} != {WINDOW_FRAMES}")
    return row


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--onnx", required=True, type=Path)
    p.add_argument("--sha256", required=True)
    p.add_argument("--git-sha", required=True, help="ml 이미지의 커밋(태그). 이미지에 git 이 없어 직접 넘깁니다")
    a = p.parse_args()

    data = a.onnx.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    if sha != a.sha256:
        raise SystemExit(f"SHA-256 불일치: 파일 {sha} != 기대 {a.sha256}")

    client = MlflowClient()
    for mv in client.search_model_versions(f"name='{MODEL_NAME}'"):
        if mv.tags.get("model_sha256") == sha:
            client.set_registered_model_alias(MODEL_NAME, ALIAS, mv.version)
            print(f"이미 등록됨: {MODEL_NAME} v{mv.version}, @{ALIAS} 맞춤")
            return

    model = onnx.load_from_string(data)
    onnx.checker.check_model(model)
    shape = [d.dim_value or d.dim_param for d in model.graph.input[0].type.tensor_type.shape.dim]
    if WINDOW_FRAMES not in shape:
        raise SystemExit(f"입력 모양 {shape} 에 {WINDOW_FRAMES}프레임 축이 없음")

    m = train_metrics()
    mlflow.set_experiment("fall-filter")
    with mlflow.start_run(run_name="register-v1-device-model") as run:
        mlflow.set_tags({"stage": "register", "source": "device-model", "git_sha": a.git_sha, "model_sha256": sha})
        mlflow.log_params({
            "arch": m["model"], "params": m["params"], "target_fps": TARGET_FPS, "window_frames": WINDOW_FRAMES,
            "input_shape": str(shape), "dataset": "AI Hub 71641 (MediaPipe pose 33)", "threshold": m["threshold"],
            "train_clips": 18128, "val_clips": 2272, "onnx_bytes": len(data),
        })
        mlflow.log_metrics({f"train_val_{k}": m[k] for k in ("f1", "precision", "recall", "roc_auc", "pr_auc", "fpr", "clip_f1", "clip_recall", "clip_fpr")})
        mlflow.log_artifact(str(REPORT), "reports")
        with tempfile.TemporaryDirectory() as d:
            raw = Path(d) / f"{sha}.onnx"
            raw.write_bytes(data)
            mlflow.log_artifact(str(raw), "device")
        info = mlflow.onnx.log_model(model, name="model", registered_model_name=MODEL_NAME)

    mv = client.get_model_version(MODEL_NAME, info.registered_model_version)
    client.set_model_version_tag(MODEL_NAME, mv.version, "model_sha256", sha)
    client.set_model_version_tag(MODEL_NAME, mv.version, "git_sha", a.git_sha)
    client.set_registered_model_alias(MODEL_NAME, ALIAS, mv.version)
    print(f"등록: {MODEL_NAME} v{mv.version} (run {run.info.run_id[:8]}), @{ALIAS}")


if __name__ == "__main__":
    main()
