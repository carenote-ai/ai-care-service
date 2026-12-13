import argparse
import os
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision
from tqdm import tqdm

VIDEO_EXTS = {".mp4", ".avi", ".mov", ".mkv", ".webm"}


def _init_worker():
    cv2.setNumThreads(1)


def extract_one_video(args):
    video_path, input_root, output_root, model_path, stride, resize_w = args
    rel_path = video_path.relative_to(input_root)
    out_path = (output_root / rel_path).with_suffix(".npy")

    if out_path.exists() and out_path.stat().st_size > 0:
        return ("skipped", str(rel_path))

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        return ("failed_open", str(rel_path))

    src_fps = cap.get(cv2.CAP_PROP_FPS)
    if not src_fps or src_fps <= 0 or src_fps > 240:
        src_fps = 30.0

    options = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=str(model_path)),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
        min_pose_detection_confidence=0.5,
        min_pose_presence_confidence=0.5,
        min_tracking_confidence=0.5,
    )

    frames_kpts = []
    frame_idx = 0
    prev_ts_ms = -1

    try:
        with vision.PoseLandmarker.create_from_options(options) as landmarker:
            while True:
                if stride > 1 and (frame_idx % stride != 0):
                    if not cap.grab():
                        break
                    frame_idx += 1
                    continue

                ret, frame = cap.read()
                if not ret:
                    break

                if resize_w and frame.shape[1] > resize_w:
                    h, w = frame.shape[:2]
                    new_h = max(2, int(round(h * (resize_w / w))))
                    frame = cv2.resize(frame, (resize_w, new_h), interpolation=cv2.INTER_LINEAR)

                ts_ms = int((frame_idx / src_fps) * 1000.0)
                if ts_ms <= prev_ts_ms:
                    ts_ms = prev_ts_ms + 1
                prev_ts_ms = ts_ms

                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                res = landmarker.detect_for_video(mp_img, ts_ms)

                kpt = np.zeros((33, 4), dtype=np.float32)
                if res.pose_landmarks:
                    for i, lm in enumerate(res.pose_landmarks[0]):
                        kpt[i] = (lm.x, lm.y, lm.z, lm.visibility)
                frames_kpts.append(kpt)
                frame_idx += 1
    except Exception as e:
        return ("error", f"{rel_path}: {e}")
    finally:
        cap.release()

    if not frames_kpts:
        return ("empty", str(rel_path))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".tmp.npy")
    np.save(tmp_path, np.stack(frames_kpts, axis=0))
    os.replace(tmp_path, out_path)
    return ("ok", str(rel_path))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-dir", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--model", default="/data/models/pose_landmarker_full.task", type=Path)
    parser.add_argument("--workers", default=max(1, os.cpu_count() or 1), type=int)
    parser.add_argument("--stride", default=1, type=int)
    parser.add_argument("--resize-w", default=640, type=int)
    parser.add_argument("--file-list", default=None, type=Path, help="Optional relative file paths list")
    args = parser.parse_args()

    if args.file_list:
        rels = [line.strip() for line in args.file_list.read_text(encoding="utf-8").splitlines() if line.strip()]
        videos = [args.input_dir / r for r in rels if (args.input_dir / r).is_file()]
    else:
        videos = sorted(
            p for p in args.input_dir.rglob("*")
            if p.is_file() and p.suffix.lower() in VIDEO_EXTS
        )
    print(f"Found {len(videos)} videos | workers={args.workers} | stride={args.stride} | resize_w={args.resize_w}", flush=True)
    t0 = time.time()

    tasks = [(v, args.input_dir, args.output_dir, args.model, args.stride, args.resize_w) for v in videos]
    stats = {"ok": 0, "skipped": 0, "failed_open": 0, "empty": 0, "error": 0}

    with ProcessPoolExecutor(max_workers=args.workers, initializer=_init_worker) as ex:
        futures = [ex.submit(extract_one_video, t) for t in tasks]
        for f in tqdm(as_completed(futures), total=len(futures)):
            status, msg = f.result()
            stats[status] = stats.get(status, 0) + 1
            if status not in ("ok", "skipped"):
                tqdm.write(f"[{status}] {msg}")

    elapsed = time.time() - t0
    print(f"Finished in {elapsed/60:.1f} min | stats={stats}", flush=True)
    if len(videos) > 0 and (stats["ok"] + stats["skipped"]) == 0:
        raise SystemExit(1)
    if len(videos) > 0 and stats["error"] > max(5, int(len(videos) * 0.05)):
        raise SystemExit(2)


if __name__ == "__main__":
    main()
