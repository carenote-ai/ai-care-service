"""재학습(ml-train)에 쓸 AI Hub 71641 묶음을 한 번 만듭니다(#202, F-AI-02).

AI Hub 좌표 원본(6GB, 60fps)은 클러스터에 올리지 않고, 학습 코드와 같은 함수로 15fps 3초 창의 특징값만 뽑아 둡니다.
- 게이트용: Validation 전체(2,272 클립)를 0.5초 간격으로 민 창. 학습 때 클립 평가(2연속)와 같은 창
- 되풀이 학습용(replay): Training에서 고른 클립의 결정적 창(낙상 중심·낙상 전·비낙상). 이어 학습이 사건 클립
  몇십 개에만 맞춰져 원래 성능을 잃지 않게 섞음

AI Hub 데이터는 공개 데이터라 로컬에서 만듭니다(명세 08 F-AI-02 8번은 운영 좌표·라벨에만 해당).
만든 파일은 MLflow 실험 fall-filter-data 의 run 에 올리고, ml-train 은 MLflow 에서 받습니다(학습 Job에 S3 권한 없음).

사용(로컬, requirements.txt 환경):
  python -m mlops.aihub_pack --npy-root pose_npy --out aihub_pack.npz
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from train_edge_models import (  # noqa: E402  (학습과 같은 창 만들기, 복사본을 만들지 않음)
    build_val_clip_windows,
    build_val_windows,
    load_split_index,
    preload_arrays,
)

WINDOW_FRAMES = 45  # 15fps × 3초, champion 입력
SEED = 42


def build(npy_root: Path, replay_clips: int) -> dict[str, np.ndarray]:
    val = load_split_index(npy_root / "Validation", npy_root / "labels" / "VL.zip")
    gate_X, slices = build_val_clip_windows(val, preload_arrays(val, "Validation"), window_frames=WINDOW_FRAMES)
    gate_clip = np.array([(i0, i1, r["is_fall"]) for i0, i1, _, r in slices], dtype=np.int32)

    train = load_split_index(npy_root / "Training", npy_root / "labels" / "TL.zip")
    pick = np.random.default_rng(SEED).choice(len(train), size=min(replay_clips, len(train)), replace=False)
    sub = [train[i] for i in sorted(pick)]
    replay_X, replay_y, _ = build_val_windows(sub, preload_arrays(sub, "Training subset"), window_frames=WINDOW_FRAMES)

    return {
        "gate_X": gate_X.astype(np.float16),
        "gate_clip": gate_clip,
        "replay_X": replay_X.astype(np.float16),
        "replay_y": replay_y.astype(np.int8),
        "meta": np.array(json.dumps({
            "dataset": "AI Hub 71641 (MediaPipe pose 33)",
            "window_frames": WINDOW_FRAMES,
            "gate_clips": len(val),
            "replay_clips": len(sub),
            "seed": SEED,
        })),
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--npy-root", required=True, type=Path, help="pose_npy (Training/, Validation/, labels/)")
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--replay-clips", type=int, default=3000)
    a = p.parse_args()
    pack = build(a.npy_root, a.replay_clips)
    np.savez_compressed(a.out, **pack)
    print(json.loads(str(pack["meta"])), {k: v.shape for k, v in pack.items() if k != "meta"})


if __name__ == "__main__":
    main()
