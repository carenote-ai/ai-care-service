"""Comprehensive FPS Performance & Cross-FPS Interpolation Experiment Runner.

Runs:
  0. Architecture shape/ONNX sanity check for window_frames in [90, 45, 30, 15]
  1. Train/Val Actor & Session overlap audit from TL.zip / VL.zip
  2. Experiment 1: Native retraining of depthwise_mstcn at 30 / 15 / 10 / 5 FPS
     (saved to models_fps/<fps>/; never overwrites models/)
  3. Experiment 2: Cross-FPS linear interpolation on existing 30fps model (models/depthwise_mstcn.pt)
     evaluated both at fixed 30fps threshold (0.79) and at per-FPS optimal threshold.
"""
import argparse
import json
import os
import platform
import sys
import time
import zipfile
from collections import Counter
from pathlib import Path

import numpy as np
import torch

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from edge_models import build_model
from pose_features import extract_features
from train_edge_models import (
    CAT_NAMES,
    build_val_clip_windows,
    build_val_windows,
    evaluate_window_and_clip,
    load_split_index,
    preload_arrays,
    slice_resampled,
    train_one,
)


def audit_actor_overlap(train_zip: Path, val_zip: Path):
    """Inspect actor_info and recording-session overlap between Training and Validation JSONs."""
    def scan(zpath: Path):
        actor_ids = Counter()
        actor_profiles = Counter()
        actor_loc_profiles = Counter()
        session_ids = Counter()
        sample_actors = []
        with zipfile.ZipFile(zpath) as z:
            for name in z.namelist():
                if not (name.lower().endswith(".json") and ("영상/" in name or name.startswith("영상"))):
                    continue
                d = json.loads(z.read(name).decode("utf-8", errors="replace"))
                ai = d.get("actor_info", {})
                si = d.get("scene_info", {})
                md = d.get("metadata", {})
                aid = str(ai.get("actor_id", "")).strip()
                age = str(ai.get("actor_age", "")).strip()
                sex = str(ai.get("actor_sex", "")).strip().lower()
                loc = str(si.get("scene_loc", "")).strip()
                sid = str(md.get("scene_id", Path(name).stem)).strip()
                # Multi-camera recording group: strip trailing _C1.._C8
                sess = sid.rsplit("_C", 1)[0] if "_C" in sid else sid
                actor_ids[aid] += 1
                actor_profiles[(aid, age, sex)] += 1
                actor_loc_profiles[(aid, age, sex, loc)] += 1
                session_ids[sess] += 1
                if len(sample_actors) < 5:
                    sample_actors.append(ai)
        return actor_ids, actor_profiles, actor_loc_profiles, session_ids, sample_actors

    tr_a, tr_p, tr_lp, tr_s, tr_samp = scan(train_zip)
    va_a, va_p, va_lp, va_s, va_samp = scan(val_zip)

    ov_a = sorted(set(tr_a) & set(va_a))
    ov_p = sorted(set(tr_p) & set(va_p))
    ov_lp = sorted(set(tr_lp) & set(va_lp))
    ov_s = sorted(set(tr_s) & set(va_s))

    val_total_clips = sum(va_a.values())
    val_clips_in_ov_a = sum(va_a[k] for k in ov_a)
    val_clips_in_ov_p = sum(va_p[k] for k in ov_p)
    val_clips_in_ov_lp = sum(va_lp[k] for k in ov_lp)
    val_clips_in_ov_s = sum(va_s[k] for k in ov_s)

    report = {
        "train_clips": sum(tr_a.values()),
        "val_clips": val_total_clips,
        "sample_actor_info": tr_samp[:3],
        "actor_id": {
            "train_unique": len(tr_a),
            "val_unique": len(va_a),
            "overlap_count": len(ov_a),
            "overlap_ratio_of_val_actors": round(len(ov_a) / max(1, len(va_a)), 4),
            "val_clips_with_overlapping_actor_id": val_clips_in_ov_a,
            "val_clip_ratio": round(val_clips_in_ov_a / max(1, val_total_clips), 4),
            "train_top10": tr_a.most_common(10),
            "val_top10": va_a.most_common(10),
            "val_only_ids": sorted(set(va_a) - set(tr_a))[:20],
        },
        "actor_profile_id_age_sex": {
            "train_unique": len(tr_p),
            "val_unique": len(va_p),
            "overlap_count": len(ov_p),
            "overlap_ratio_of_val_profiles": round(len(ov_p) / max(1, len(va_p)), 4),
            "val_clips_in_overlap": val_clips_in_ov_p,
            "val_clip_ratio": round(val_clips_in_ov_p / max(1, val_total_clips), 4),
        },
        "actor_loc_profile": {
            "train_unique": len(tr_lp),
            "val_unique": len(va_lp),
            "overlap_count": len(ov_lp),
            "overlap_ratio_of_val": round(len(ov_lp) / max(1, len(va_lp)), 4),
            "val_clips_in_overlap": val_clips_in_ov_lp,
            "val_clip_ratio": round(val_clips_in_ov_lp / max(1, val_total_clips), 4),
        },
        "recording_session_8cam_group": {
            "train_unique_sessions": len(tr_s),
            "val_unique_sessions": len(va_s),
            "overlap_sessions": len(ov_s),
            "val_clips_in_overlap_sessions": val_clips_in_ov_s,
        },
    }
    print("\n=== ACTOR & SESSION OVERLAP AUDIT ===", flush=True)
    print(json.dumps(report, indent=2, ensure_ascii=False), flush=True)
    return report


def downsample_and_linear_interp(arr: np.ndarray, start_f: int, span_f: int, low_len: int, target_len: int = 90) -> np.ndarray:
    """Capture 3s window at low_len frames (simulating low FPS), then linearly interpolate to target_len (90)."""
    low = slice_resampled(arr, start_f, span_f, out_len=low_len)  # (M, 33, 4) float32
    if low_len == target_len:
        return low
    t_src = np.linspace(0.0, 1.0, low_len, dtype=np.float32)
    t_dst = np.linspace(0.0, 1.0, target_len, dtype=np.float32)
    flat = low.reshape(low_len, -1)  # (M, 132)
    # Vectorized linear interpolation along axis 0
    pos = t_dst * (low_len - 1)
    lo = np.floor(pos).astype(np.int64)
    hi = np.minimum(lo + 1, low_len - 1)
    w = (pos - lo)[:, None]
    interp = (1.0 - w) * flat[lo] + w * flat[hi]
    return interp.reshape(target_len, 33, 4).astype(np.float32)


def build_interp_val_sets(val_records, val_arrays, input_fps: float, target_len: int = 90):
    """Build deterministic window + sliding-clip sets captured at input_fps then linearly interpolated to 90."""
    low_len = round(3.0 * input_fps)
    span = 180
    X_list, yb_list, yc_list = [], [], []
    for r, arr in zip(val_records, val_arrays):
        T = arr.shape[0]
        if r["is_fall"] == 1:
            fs, fe = r["fall_start"], r["fall_end"]
            center = (fs + fe) // 2 if fe > fs else T // 2
            start_f = max(0, min(T - span, center - span // 2))
            X_list.append(extract_features(downsample_and_linear_interp(arr, start_f, span, low_len, target_len)))
            yb_list.append(1)
            yc_list.append(r["cat_id"])
            if fs >= 200:
                X_list.append(extract_features(downsample_and_linear_interp(arr, 0, span, low_len, target_len)))
                yb_list.append(0)
                yc_list.append(0)
        else:
            for s in (0, max(0, (T - span) // 2), max(0, T - span)):
                X_list.append(extract_features(downsample_and_linear_interp(arr, s, span, low_len, target_len)))
                yb_list.append(0)
                yc_list.append(0)
    X_val = np.stack(X_list, axis=0).astype(np.float32)
    yb_val = np.array(yb_list, dtype=np.int64)
    yc_val = np.array(yc_list, dtype=np.int64)

    all_clip_wins = []
    clip_slices = []
    step = 30
    for r, arr in zip(val_records, val_arrays):
        T = arr.shape[0]
        starts = list(range(0, max(1, T - span + 1), step))
        idx0 = len(all_clip_wins)
        for s in starts:
            all_clip_wins.append(extract_features(downsample_and_linear_interp(arr, s, span, low_len, target_len)))
        clip_slices.append((idx0, len(all_clip_wins), starts, r))
    X_clip = np.stack(all_clip_wins, axis=0).astype(np.float32)
    return X_val, yb_val, yc_val, (X_clip, clip_slices)


def run_cross_fps_experiment(existing_30fps_pt: Path, val_records, val_arrays, device, fps_list):
    print(f"\n=== EXPERIMENT 2: CROSS-FPS LINEAR INTERPOLATION ON EXISTING 30FPS MODEL ({existing_30fps_pt}) ===", flush=True)
    ckpt = torch.load(existing_30fps_pt, map_location="cpu", weights_only=False)
    model = build_model(ckpt["model_name"], window_frames=ckpt.get("window_frames", 90)).to(device)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    base_th = float(ckpt.get("threshold", 0.79))
    print(f"Loaded {ckpt['model_name']} (window_frames={ckpt.get('window_frames', 90)}, saved_threshold={base_th:.2f})", flush=True)

    cross_fixed = []
    cross_tuned = []
    for fps in fps_list:
        t0 = time.time()
        X_val, yb_val, yc_val, pre_clip = build_interp_val_sets(val_records, val_arrays, input_fps=fps, target_len=90)
        m_fixed = evaluate_window_and_clip(
            model, X_val, yb_val, yc_val, val_records, val_arrays, device,
            window_frames=90, precomputed_clip=pre_clip, fixed_threshold=base_th,
        )
        m_tuned = evaluate_window_and_clip(
            model, X_val, yb_val, yc_val, val_records, val_arrays, device,
            window_frames=90, precomputed_clip=pre_clip, fixed_threshold=None,
        )
        entry_fixed = {"input_fps": fps, "captured_frames": round(3.0 * fps), "interp_frames": 90, "mode": "fixed_th_0.79", **m_fixed}
        entry_tuned = {"input_fps": fps, "captured_frames": round(3.0 * fps), "interp_frames": 90, "mode": "tuned_th", **m_tuned}
        cross_fixed.append(entry_fixed)
        cross_tuned.append(entry_tuned)
        print(
            f"  [Cross {fps:2d}fps->90 | fixed th={base_th:.2f}] winF1={m_fixed['f1']:.4f} clipF1={m_fixed['clip_f1']:.4f} "
            f"clipRec={m_fixed['clip_recall']:.4f} missed={m_fixed['clip_fn']}/1704 FP={m_fixed['clip_fp']} ({time.time()-t0:.1f}s)",
            flush=True,
        )
        print(
            f"  [Cross {fps:2d}fps->90 | tuned th={m_tuned['threshold']:.2f}] winF1={m_tuned['f1']:.4f} clipF1={m_tuned['clip_f1']:.4f} "
            f"clipRec={m_tuned['clip_recall']:.4f} missed={m_tuned['clip_fn']}/1704 FP={m_tuned['clip_fp']}",
            flush=True,
        )
    return {"base_threshold": base_th, "fixed_threshold": cross_fixed, "tuned_threshold": cross_tuned}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=Path(__file__).resolve().parent.parent, type=Path)
    parser.add_argument("--epochs", default=25, type=int)
    parser.add_argument("--batch-size", default=128, type=int)
    parser.add_argument("--lr", default=1.5e-3, type=float)
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "mps", "cpu"])
    args = parser.parse_args()

    root = args.root
    train_npy = root / "pose_npy" / "Training"
    val_npy = root / "pose_npy" / "Validation"
    train_label = root / "pose_npy" / "labels" / "TL.zip"
    val_label = root / "pose_npy" / "labels" / "VL.zip"
    existing_30fps_pt = root / "models" / "depthwise_mstcn.pt"
    out_fps_root = root / "models_fps"
    reports_dir = root / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)

    if args.device == "auto":
        if torch.cuda.is_available():
            device = torch.device("cuda")
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            device = torch.device("mps")
        else:
            device = torch.device("cpu")
    else:
        device = torch.device(args.device)

    num_workers = 0 if platform.system() == "Darwin" else 8
    print(f"=== FPS EXPERIMENT START | device={device} | epochs={args.epochs} | num_workers={num_workers} ===", flush=True)

    # 0. Sanity check all 3 models at all 4 window lengths
    for wf in (90, 45, 30, 15):
        dummy = torch.randn(2, wf, 110)
        for mname in ("depthwise_mstcn", "tiny_transformer", "light_cnn_gru"):
            m = build_model(mname, window_frames=wf).eval()
            with torch.no_grad():
                fl, tl = m(dummy)
            assert fl.shape == (2,) and tl.shape == (2, 4), f"Bad shape {mname} wf={wf}"
    print("Architecture sanity check PASSED for all 3 models x [90, 45, 30, 15] frames!", flush=True)

    # 1. Actor / Session overlap audit
    actor_audit = audit_actor_overlap(train_label, val_label)

    # 2. Load pose arrays ONCE into RAM
    train_records = load_split_index(train_npy, train_label)
    val_records = load_split_index(val_npy, val_label)
    print(f"Matched records: Train={len(train_records)}, Val={len(val_records)}", flush=True)
    train_arrays = preload_arrays(train_records, "Train")
    val_arrays = preload_arrays(val_records, "Val")

    fps_list = [30, 15, 10, 5]

    # 3. Experiment 2 first (fast ~20s!) — Cross-FPS linear interpolation on untouched existing 30fps model
    cross_results = run_cross_fps_experiment(existing_30fps_pt, val_records, val_arrays, device, fps_list)

    # 4. Experiment 1 — Native training of depthwise_mstcn at 30 / 15 / 10 / 5 FPS
    native_results = []
    for fps in fps_list:
        wf = round(3.0 * fps)
        fps_dir = out_fps_root / str(fps)
        fps_dir.mkdir(parents=True, exist_ok=True)
        X_val, yb_val, yc_val = build_val_windows(val_records, val_arrays, window_frames=wf)
        pre_clip = build_val_clip_windows(val_records, val_arrays, window_frames=wf)
        res = train_one(
            "depthwise_mstcn",
            train_records, train_arrays,
            val_records, val_arrays,
            X_val, yb_val, yc_val,
            out_dir=fps_dir,
            epochs=args.epochs,
            batch_size=args.batch_size,
            lr=args.lr,
            device=device,
            target_fps=float(fps),
            window_frames=wf,
            num_workers=num_workers,
            precomputed_clip=pre_clip,
        )
        (fps_dir / "eval_result.json").write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
        native_results.append(res)

    full_out = {
        "config": {
            "model": "depthwise_mstcn",
            "epochs": args.epochs,
            "batch_size": args.batch_size,
            "lr": args.lr,
            "seed": 42,
            "device": str(device),
            "train_clips": len(train_records),
            "val_clips": len(val_records),
            "val_fall_clips": sum(r["is_fall"] for r in val_records),
            "val_nonfall_clips": sum(1 - r["is_fall"] for r in val_records),
        },
        "actor_audit": actor_audit,
        "native_fps_results": native_results,
        "cross_fps_interp_results": cross_results,
    }
    out_json = reports_dir / "fps_experiment_results.json"
    out_json.write_text(json.dumps(full_out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n=== ALL EXPERIMENTS COMPLETE! Saved raw results to {out_json} ===", flush=True)


if __name__ == "__main__":
    main()
