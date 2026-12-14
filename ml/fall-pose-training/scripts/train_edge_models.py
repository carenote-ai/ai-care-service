"""Train, evaluate, compare, and export 3 smartphone/edge fall detection models:
  1. depthwise_mstcn   (Pure 1D-CNN, ~361 KB FP32)
  2. tiny_transformer  (Conv stem + 3-layer Transformer, ~562 KB FP32)
  3. light_cnn_gru     (Conv stem + 2-layer GRU, ~520 KB FP32)
Exports PyTorch (.pt), ONNX FP32, ONNX INT8, single-CPU latency benchmarks, and eval_report.md.
"""
import argparse
import json
import os
import shutil
import time
import zipfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnxruntime.quantization import CalibrationDataReader, QuantFormat, QuantType, quantize_dynamic, quantize_static
from sklearn.metrics import (
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, Dataset

from edge_models import build_model
from pose_features import FEATURE_DIM, WINDOW_FRAMES, augment_raw_window, extract_features

CAT_MAP = {"비낙상": 0, "전면낙상": 1, "후면낙상": 2, "측면낙상": 3}
CAT_NAMES = ["non_fall", "front_fall", "back_fall", "side_fall"]


def load_split_index(npy_root: Path, label_zip: Path):
    """Match all extracted .npy files with their exact JSON metadata inside TL.zip/VL.zip."""
    npy_map = {}
    for p in npy_root.rglob("*.npy"):
        npy_map[p.stem] = p

    records = []
    with zipfile.ZipFile(label_zip) as z:
        for name in z.namelist():
            if not (name.lower().endswith(".json") and ("영상/" in name or name.startswith("영상"))):
                continue
            stem = Path(name).stem
            npy_path = npy_map.get(stem)
            if npy_path is None:
                continue
            d = json.loads(z.read(name).decode("utf-8", errors="replace"))
            si = d.get("scene_info", {})
            sd = d.get("sensordata", {})
            is_fall = 1 if si.get("scene_IsFall") == "낙상" else 0
            cat_id = CAT_MAP.get(si.get("scene_cat_name", "비낙상"), 0)
            s_frame = int(sd.get("fall_start_frame", 0) or 0)
            e_frame = int(sd.get("fall_end_frame", 0) or 0)
            method = si.get("scene_method", "none")
            records.append({
                "id": stem,
                "npy": npy_path,
                "is_fall": is_fall,
                "cat_id": cat_id,
                "fall_start": s_frame,
                "fall_end": e_frame,
                "method": method,
            })
    records.sort(key=lambda r: r["id"])
    return records


def preload_arrays(records, label="split"):
    """Load all .npy arrays into RAM (float16 to save memory: ~3.5GB for 18k clips on 64GB RAM)."""
    t0 = time.time()
    arrays = []
    for r in records:
        arr = np.load(r["npy"]).astype(np.float16)
        arrays.append(arr)
    gb = sum(a.nbytes for a in arrays) / (1024 ** 3)
    print(f"[{label}] Preloaded {len(arrays)} clips into RAM ({gb:.2f} GB) in {time.time()-t0:.1f}s", flush=True)
    return arrays


def slice_resampled(arr: np.ndarray, start_f: int, span_f: int, out_len: int = WINDOW_FRAMES) -> np.ndarray:
    """Slice [start_f : start_f + span_f] from native 60fps clip and resample uniformly to out_len (90 @ 30fps)."""
    T = arr.shape[0]
    start_f = max(0, min(start_f, max(0, T - 2)))
    end_f = min(T - 1, start_f + max(2, span_f) - 1)
    idx = np.linspace(start_f, end_f, out_len).round().astype(np.int64)
    idx = np.clip(idx, 0, T - 1)
    return arr[idx].astype(np.float32)


class EdgeFallTrainDataset(Dataset):
    """Dynamic sliding-window sampling with pre-fall hard negatives & edge FPS/noise augmentations."""
    def __init__(self, records, arrays, seed: int = 42, window_frames: int = WINDOW_FRAMES):
        self.records = records
        self.arrays = arrays
        self.window_frames = window_frames
        self.samples = []  # (rec_idx, mode): "fall_pos", "prefall_neg", "nonfall_neg"
        for i, r in enumerate(records):
            if r["is_fall"] == 1:
                self.samples.append((i, "fall_pos"))
                # Pre-fall hard negative from same clip when enough normal frames precede fall
                if r["fall_start"] >= 190:
                    self.samples.append((i, "prefall_neg"))
            else:
                # Oversample non-fall clips 2x to balance ~50/50 with fall positives
                self.samples.append((i, "nonfall_neg"))
                self.samples.append((i, "nonfall_neg"))
        self.base_seed = seed
        self.epoch = 0

    def set_epoch(self, ep: int):
        self.epoch = ep

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, idx):
        rec_idx, mode = self.samples[idx]
        r = self.records[rec_idx]
        arr = self.arrays[rec_idx]
        T = arr.shape[0]
        rng = np.random.default_rng(self.base_seed + self.epoch * 1_000_003 + idx)

        # Temporal speed jitter: 0.78x ~ 1.22x around 180 native frames (3s @ 60fps -> 90 @ 30fps)
        span = int(round(180 * rng.uniform(0.78, 1.22)))
        span = min(span, T)

        if mode == "fall_pos":
            fs, fe = r["fall_start"], r["fall_end"]
            if fe <= fs:
                fs, fe = T // 2 - 30, T // 2 + 30
            # Ensure fall core overlaps strongly inside the 3s window with random offset
            lo = max(0, fe - span + 20)
            hi = min(T - span, fs - 20)
            if hi < lo:
                center = (fs + fe) // 2
                start_f = max(0, min(T - span, center - span // 2))
            else:
                start_f = int(rng.integers(lo, hi + 1))
            y_bin = 1.0
            y_cat = r["cat_id"]
        elif mode == "prefall_neg":
            max_end = max(span, r["fall_start"] - 20)
            hi = max(0, max_end - span)
            start_f = int(rng.integers(0, hi + 1)) if hi > 0 else 0
            y_bin = 0.0
            y_cat = 0
        else:
            hi = max(0, T - span)
            start_f = int(rng.integers(0, hi + 1)) if hi > 0 else 0
            y_bin = 0.0
            y_cat = 0

        raw_win = slice_resampled(arr, start_f, span, self.window_frames)
        raw_win = augment_raw_window(raw_win, rng)
        feats = extract_features(raw_win)  # (window_frames, 110)
        return (
            torch.from_numpy(feats),
            torch.tensor(y_bin, dtype=torch.float32),
            torch.tensor(y_cat, dtype=torch.long),
        )


def build_val_windows(records, arrays, window_frames: int = WINDOW_FRAMES):
    """Deterministic validation window set (positive + pre-fall hard neg + non-fall windows)."""
    X_list, yb_list, yc_list = [], [], []
    span = 180  # exact 3.0s @ 60fps -> window_frames @ target_fps
    for r, arr in zip(records, arrays):
        T = arr.shape[0]
        if r["is_fall"] == 1:
            fs, fe = r["fall_start"], r["fall_end"]
            center = (fs + fe) // 2 if fe > fs else T // 2
            start_f = max(0, min(T - span, center - span // 2))
            X_list.append(extract_features(slice_resampled(arr, start_f, span, out_len=window_frames)))
            yb_list.append(1)
            yc_list.append(r["cat_id"])
            if fs >= 200:
                X_list.append(extract_features(slice_resampled(arr, 0, span, out_len=window_frames)))
                yb_list.append(0)
                yc_list.append(0)
        else:
            for s in (0, max(0, (T - span) // 2), max(0, T - span)):
                X_list.append(extract_features(slice_resampled(arr, s, span, out_len=window_frames)))
                yb_list.append(0)
                yc_list.append(0)
    X = np.stack(X_list, axis=0).astype(np.float32)
    yb = np.array(yb_list, dtype=np.int64)
    yc = np.array(yc_list, dtype=np.int64)
    return X, yb, yc


def build_val_clip_windows(val_records, val_arrays, window_frames: int = WINDOW_FRAMES, step: int = 30):
    """Precompute sliding windows across full 10s Validation clips (step=0.5s=30 native frames)."""
    all_clip_wins = []
    clip_slices = []
    span = 180
    for r, arr in zip(val_records, val_arrays):
        T = arr.shape[0]
        starts = list(range(0, max(1, T - span + 1), step))
        idx0 = len(all_clip_wins)
        for s in starts:
            all_clip_wins.append(extract_features(slice_resampled(arr, s, span, out_len=window_frames)))
        clip_slices.append((idx0, len(all_clip_wins), starts, r))
    X_clip = np.stack(all_clip_wins, axis=0).astype(np.float32)
    return X_clip, clip_slices


@torch.no_grad()
def evaluate_window_and_clip(
    model,
    X_val,
    yb_val,
    yc_val,
    val_records,
    val_arrays,
    device,
    window_frames: int = WINDOW_FRAMES,
    precomputed_clip=None,
    fixed_threshold: float | None = None,
):
    model.eval()
    # 1. Window-level probabilities
    probs = []
    type_preds = []
    bs = 256
    for i in range(0, len(X_val), bs):
        xb = torch.from_numpy(X_val[i:i + bs]).to(device)
        fl, tl = model(xb)
        probs.append(torch.sigmoid(fl).cpu().numpy())
        type_preds.append(tl.argmax(dim=-1).cpu().numpy())
    probs = np.concatenate(probs)
    type_preds = np.concatenate(type_preds)

    # Tune optimal binary threshold on validation windows (F1) unless fixed_threshold provided
    if fixed_threshold is not None:
        best_th = float(fixed_threshold)
    else:
        best_th, best_f1 = 0.5, -1.0
        for th in np.linspace(0.25, 0.85, 61):
            f1 = f1_score(yb_val, (probs >= th).astype(int), zero_division=0)
            if f1 > best_f1:
                best_f1, best_th = f1, float(th)

    preds = (probs >= best_th).astype(int)
    tn, fp, fn, tp = confusion_matrix(yb_val, preds, labels=[0, 1]).ravel()
    win_missed_by_cat = {}
    win_total_by_cat = {}
    for cid in (1, 2, 3):
        cname = CAT_NAMES[cid]
        mask = (yc_val == cid)
        win_total_by_cat[cname] = int(mask.sum())
        win_missed_by_cat[cname] = int(((preds == 0) & mask).sum())

    win_metrics = {
        "threshold": best_th,
        "f1": float(f1_score(yb_val, preds, zero_division=0)),
        "precision": float(precision_score(yb_val, preds, zero_division=0)),
        "recall": float(recall_score(yb_val, preds, zero_division=0)),
        "roc_auc": float(roc_auc_score(yb_val, probs)),
        "pr_auc": float(average_precision_score(yb_val, probs)),
        "fpr": float(fp / max(1, fp + tn)),
        "win_tp": int(tp),
        "win_fp": int(fp),
        "win_fn": int(fn),
        "win_tn": int(tn),
        "win_missed_by_cat": win_missed_by_cat,
        "win_total_by_cat": win_total_by_cat,
        "type_acc": float((type_preds == yc_val).mean()),
    }

    # 2. Real-time sliding-window simulation across full 10s Validation clips (step = 0.5s = 30 native frames)
    if precomputed_clip is not None:
        X_clip, clip_slices = precomputed_clip
    else:
        X_clip, clip_slices = build_val_clip_windows(val_records, val_arrays, window_frames=window_frames)

    span = 180
    clip_probs = []
    for i in range(0, len(X_clip), bs):
        xb = torch.from_numpy(X_clip[i:i + bs]).to(device)
        fl, _ = model(xb)
        clip_probs.append(torch.sigmoid(fl).cpu().numpy())
    clip_probs = np.concatenate(clip_probs)

    clip_y_true = []
    clip_y_pred = []
    latencies_sec = []
    clip_missed_by_cat = {CAT_NAMES[c]: 0 for c in (1, 2, 3)}
    clip_total_by_cat = {CAT_NAMES[c]: 0 for c in (1, 2, 3)}

    for idx0, idx1, starts, r in clip_slices:
        ps = clip_probs[idx0:idx1]
        # Debounce rule: 2 consecutive sliding windows >= threshold
        hits = (ps >= best_th).astype(int)
        alarm_idx = -1
        for k in range(len(hits) - 1):
            if hits[k] == 1 and hits[k + 1] == 1:
                alarm_idx = k + 1
                break
        if alarm_idx == -1 and hits.max() == 1 and len(hits) == 1:
            alarm_idx = 0
        pred_clip = 1 if alarm_idx >= 0 else 0
        clip_y_true.append(r["is_fall"])
        clip_y_pred.append(pred_clip)
        if r["is_fall"] == 1:
            cname = CAT_NAMES[r["cat_id"]]
            clip_total_by_cat[cname] += 1
            if pred_clip == 0:
                clip_missed_by_cat[cname] += 1
            else:
                trigger_frame = starts[alarm_idx] + span
                latencies_sec.append((trigger_frame - r["fall_start"]) / 60.0)

    ctn, cfp, cfn, ctp = confusion_matrix(clip_y_true, clip_y_pred, labels=[0, 1]).ravel()
    clip_metrics = {
        "clip_f1": float(f1_score(clip_y_true, clip_y_pred, zero_division=0)),
        "clip_precision": float(precision_score(clip_y_true, clip_y_pred, zero_division=0)),
        "clip_recall": float(recall_score(clip_y_true, clip_y_pred, zero_division=0)),
        "clip_fpr": float(cfp / max(1, cfp + ctn)),
        "clip_tp": int(ctp),
        "clip_fp": int(cfp),
        "clip_fn": int(cfn),
        "clip_tn": int(ctn),
        "clip_missed_by_cat": clip_missed_by_cat,
        "clip_total_by_cat": clip_total_by_cat,
        "median_latency_s": float(np.median(latencies_sec)) if latencies_sec else -1.0,
    }
    return {**win_metrics, **clip_metrics}


def export_and_benchmark_onnx(model, model_name: str, out_dir: Path, sample_x: np.ndarray):
    model_cpu = model.cpu().eval()
    fp32_path = out_dir / f"{model_name}_fp32.onnx"
    int8_path = out_dir / f"{model_name}_int8.onnx"
    dummy = torch.from_numpy(sample_x[:1].astype(np.float32))

    # Export static-shape ONNX (best compatibility for mobile/edge runtimes)
    torch.onnx.export(
        model_cpu,
        dummy,
        str(fp32_path),
        input_names=["pose_features"],
        output_names=["fall_logit", "type_logits"],
        opset_version=17,
        dynamo=False,
    )
    onnx.checker.check_model(str(fp32_path))

    # Edge-compatible INT8 quantization (QDQ static for pure Conv1D; MatMul/Gemm QUInt8 for Transformer/GRU)
    if model_name == "depthwise_mstcn":
        class _Calib(CalibrationDataReader):
            def __init__(self, arr):
                self._it = iter([{"pose_features": arr[i:i+1].astype(np.float32)} for i in range(min(64, len(arr)))])
            def get_next(self):
                return next(self._it, None)
        quantize_static(
            model_input=str(fp32_path),
            model_output=str(int8_path),
            calibration_data_reader=_Calib(sample_x),
            quant_format=QuantFormat.QDQ,
            activation_type=QuantType.QUInt8,
            weight_type=QuantType.QInt8,
        )
    else:
        quantize_dynamic(
            model_input=str(fp32_path),
            model_output=str(int8_path),
            weight_type=QuantType.QUInt8,
            op_types_to_quantize=["MatMul", "Gemm"],
        )

    # Verify numerical parity & benchmark single-CPU-thread latency
    with torch.no_grad():
        pt_fl, pt_tl = model_cpu(dummy)
        pt_fl = pt_fl.numpy()

    def bench_ort(onnx_path: Path, n_runs: int = 200):
        so = ort.SessionOptions()
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        sess = ort.InferenceSession(str(onnx_path), sess_options=so, providers=["CPUExecutionProvider"])
        inp = {"pose_features": sample_x[:1].astype(np.float32)}
        for _ in range(20):
            out = sess.run(None, inp)
        t0 = time.perf_counter()
        for _ in range(n_runs):
            out = sess.run(None, inp)
        ms = (time.perf_counter() - t0) * 1000.0 / n_runs
        max_diff = float(np.max(np.abs(out[0] - pt_fl)))
        kb = onnx_path.stat().st_size / 1024.0
        return kb, ms, max_diff

    fp32_kb, fp32_ms, fp32_diff = bench_ort(fp32_path)
    int8_kb, int8_ms, int8_diff = bench_ort(int8_path)
    return {
        "fp32_path": str(fp32_path),
        "int8_path": str(int8_path),
        "fp32_kb": fp32_kb,
        "fp32_ms": fp32_ms,
        "fp32_diff": fp32_diff,
        "int8_kb": int8_kb,
        "int8_ms": int8_ms,
        "int8_diff": int8_diff,
    }


def train_one(name: str, train_records, train_arrays, val_records, val_arrays, X_val, yb_val, yc_val,
              out_dir: Path, epochs: int, batch_size: int, lr: float, device: torch.device,
              target_fps: float = 30.0, window_frames: int = WINDOW_FRAMES, num_workers: int = 0,
              precomputed_clip=None):
    print(f"\n================ TRAINING: {name} (target_fps={target_fps}, window_frames={window_frames}) ================", flush=True)
    t0 = time.time()
    torch.manual_seed(42)
    model = build_model(name, window_frames=window_frames).to(device)
    n_params = sum(p.numel() for p in model.parameters())
    print(f"[{name}] params={n_params:,}", flush=True)

    train_ds = EdgeFallTrainDataset(train_records, train_arrays, seed=42, window_frames=window_frames)
    loader_kw = dict(batch_size=batch_size, shuffle=True, num_workers=num_workers, pin_memory=False)
    if num_workers > 0:
        loader_kw["persistent_workers"] = True
    train_loader = DataLoader(train_ds, **loader_kw)

    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=2e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs, eta_min=lr * 0.02)
    bce = nn.BCEWithLogitsLoss()
    ce = nn.CrossEntropyLoss(label_smoothing=0.05)

    best_score = -1.0
    best_metrics = None
    best_state = None
    patience_left = 7

    for ep in range(1, epochs + 1):
        train_ds.set_epoch(ep)
        model.train()
        tr_loss = 0.0
        n_batches = 0
        ep_t0 = time.time()
        for xb, yb, yc in train_loader:
            xb, yb, yc = xb.to(device), yb.to(device), yc.to(device)
            opt.zero_grad(set_to_none=True)
            fl, tl = model(xb)
            loss = bce(fl, yb) + 0.35 * ce(tl, yc)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()
            tr_loss += float(loss.item())
            n_batches += 1
        sched.step()

        m = evaluate_window_and_clip(
            model, X_val, yb_val, yc_val, val_records, val_arrays, device,
            window_frames=window_frames, precomputed_clip=precomputed_clip,
        )
        score = 0.5 * m["f1"] + 0.5 * m["clip_f1"]
        print(
            f"[{name}] Ep {ep:02d}/{epochs} ({time.time()-ep_t0:.1f}s) | loss={tr_loss/max(1,n_batches):.4f} "
            f"| winF1={m['f1']:.4f} (P={m['precision']:.3f} R={m['recall']:.3f} FN={m['win_fn']} FP={m['win_fp']} AUC={m['roc_auc']:.4f}) "
            f"| clipF1={m['clip_f1']:.4f} (R={m['clip_recall']:.3f} FN={m['clip_fn']} FP={m['clip_fp']}) | typeAcc={m['type_acc']:.3f}",
            flush=True,
        )
        if score > best_score:
            best_score = score
            best_metrics = m
            best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}
            patience_left = 7
        else:
            patience_left -= 1
            if patience_left <= 0 and ep >= 12:
                print(f"[{name}] Early stopping at epoch {ep}", flush=True)
                break

    model.load_state_dict(best_state)
    pt_path = out_dir / f"{name}.pt"
    torch.save({
        "model_name": name,
        "state_dict": best_state,
        "window_frames": window_frames,
        "feature_dim": FEATURE_DIM,
        "target_fps": target_fps,
        "threshold": best_metrics["threshold"],
        "cat_names": CAT_NAMES,
        "metrics": best_metrics,
    }, pt_path)

    onnx_info = export_and_benchmark_onnx(model, name, out_dir, X_val)
    result = {
        "model": name,
        "target_fps": target_fps,
        "window_frames": window_frames,
        "params": n_params,
        "train_min": round((time.time() - t0) / 60.0, 2),
        **best_metrics,
        **onnx_info,
        "pt_path": str(pt_path),
    }
    print(f"[{name}] EXPORT OK | FP32={onnx_info['fp32_kb']:.0f}KB ({onnx_info['fp32_ms']:.2f}ms/1-core) | INT8={onnx_info['int8_kb']:.0f}KB ({onnx_info['int8_ms']:.2f}ms/1-core)", flush=True)
    return result


def write_report(results, out_dir: Path, train_n: int, val_n: int, target_fps: float = 30.0, window_frames: int = WINDOW_FRAMES):
    results_sorted = sorted(results, key=lambda r: 0.5 * r["f1"] + 0.5 * r["clip_f1"], reverse=True)
    best = results_sorted[0]

    # Copy winner as best_fall_model.*
    shutil.copy2(best["pt_path"], out_dir / "best_fall_model.pt")
    shutil.copy2(best["fp32_path"], out_dir / "best_fall_model_fp32.onnx")
    shutil.copy2(best["int8_path"], out_dir / "best_fall_model_int8.onnx")

    lines = [
        "# AI Hub 71641 Real-Time Edge Fall Detection Model Comparison Report",
        "",
        f"- **Dataset**: AI Hub `71641` (낙상사고 위험동작 영상-센서 쌍 데이터)",
        f"- **Matched Clips**: Training `{train_n:,}` clips | Validation `{val_n:,}` clips (MediaPipe `pose_landmarker_full`, 600 frames/clip)",
        f"- **Edge Input Spec**: 3.0s Sliding Window @ {target_fps:g} FPS (`{window_frames} frames × 110 physics/pose features`), FPS-jitter & smartphone-noise augmented",
        f"- **Selected Best Model**: **`{best['model']}`** (Window F1 `{best['f1']:.4f}`, Real-Time Clip F1 `{best['clip_f1']:.4f}`, Optimal Threshold `{best['threshold']:.2f}`)",
        "",
        "## 3-Model Head-to-Head Comparison (Validation Set)",
        "",
        "| Model | Params | Win F1 | Win Prec | Win Rec | Win FPR | ROC-AUC | Clip F1 (2-hit) | Clip Rec | Clip FPR | 4-Class Acc | FP32 Size | INT8 Size | 1-Core CPU (FP32 / INT8) |",
        "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in results_sorted:
        lines.append(
            f"| **{r['model']}** | {r['params']:,} | {r['f1']:.4f} | {r['precision']:.4f} | {r['recall']:.4f} | "
            f"{r['fpr']:.4f} | {r['roc_auc']:.4f} | {r['clip_f1']:.4f} | {r['clip_recall']:.4f} | {r['clip_fpr']:.4f} | "
            f"{r['type_acc']:.4f} | {r['fp32_kb']:.0f} KB | {r['int8_kb']:.0f} KB | {r['fp32_ms']:.2f} ms / {r['int8_ms']:.2f} ms |"
        )
    lines += [
        "",
        "## Output Files",
        "- `best_fall_model.pt` / `best_fall_model_fp32.onnx` / `best_fall_model_int8.onnx` — Best overall model",
        "- `depthwise_mstcn.*` — Pure 1D-CNN (highest mobile/TFLite/CoreML acceleration compatibility)",
        "- `tiny_transformer.*` — Lightweight Temporal Transformer (Conv stem + 3 encoder layers)",
        "- `light_cnn_gru.*` — Lightweight 1D-CNN + 2-layer GRU",
        "- `eval_results.json` — Raw structured benchmark JSON",
    ]
    (out_dir / "eval_report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (out_dir / "eval_results.json").write_text(json.dumps(results_sorted, indent=2, ensure_ascii=False), encoding="utf-8")
    print("\n".join(lines), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--train-npy", default="/data/pose_npy/Training", type=Path)
    parser.add_argument("--val-npy", default="/data/pose_npy/Validation", type=Path)
    parser.add_argument("--train-label", default="/data/dataset/Training/labels/TL.zip", type=Path)
    parser.add_argument("--val-label", default="/data/dataset/Validation/labels/VL.zip", type=Path)
    parser.add_argument("--out-dir", default="/data/models_trained", type=Path)
    parser.add_argument("--target-fps", default=30.0, type=float, help="Target FPS for 3.0s sliding window (e.g. 30, 15, 10, 5)")
    parser.add_argument("--epochs", default=25, type=int)
    parser.add_argument("--batch-size", default=128, type=int)
    parser.add_argument("--lr", default=1.5e-3, type=float)
    parser.add_argument("--num-workers", default=-1, type=int, help="DataLoader workers (-1=auto: 0 on macOS, 8 on Linux)")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "mps", "cpu"])
    parser.add_argument("--models", default="depthwise_mstcn,tiny_transformer,light_cnn_gru")
    args = parser.parse_args()

    window_frames = round(3.0 * args.target_fps)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    if args.device == "auto":
        if torch.cuda.is_available():
            device = torch.device("cuda")
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            device = torch.device("mps")
        else:
            device = torch.device("cpu")
    else:
        device = torch.device(args.device)

    if device.type == "cpu":
        torch.set_num_threads(max(1, min(24, (os.cpu_count() or 8) - 4)))

    if args.num_workers < 0:
        import platform
        num_workers = 0 if platform.system() == "Darwin" else 8
    else:
        num_workers = args.num_workers

    print(
        f"Device: {device} | target_fps={args.target_fps:g} | window_frames={window_frames} "
        f"| num_workers={num_workers} | torch_threads={torch.get_num_threads()}",
        flush=True,
    )

    train_records = load_split_index(args.train_npy, args.train_label)
    val_records = load_split_index(args.val_npy, args.val_label)
    print(f"Matched records: Train={len(train_records)}, Val={len(val_records)}", flush=True)
    if len(train_records) == 0 or len(val_records) == 0:
        raise SystemExit("No matched records found!")

    train_arrays = preload_arrays(train_records, "Train")
    val_arrays = preload_arrays(val_records, "Val")
    X_val, yb_val, yc_val = build_val_windows(val_records, val_arrays, window_frames=window_frames)
    precomputed_clip = build_val_clip_windows(val_records, val_arrays, window_frames=window_frames)
    print(
        f"Validation deterministic windows: {X_val.shape} (pos={yb_val.sum()}, neg={(yb_val==0).sum()}) "
        f"| clip_windows={precomputed_clip[0].shape}",
        flush=True,
    )

    results = []
    for name in [m.strip() for m in args.models.split(",") if m.strip()]:
        res = train_one(
            name, train_records, train_arrays, val_records, val_arrays,
            X_val, yb_val, yc_val, args.out_dir, args.epochs, args.batch_size, args.lr, device,
            target_fps=args.target_fps, window_frames=window_frames, num_workers=num_workers,
            precomputed_clip=precomputed_clip,
        )
        results.append(res)

    write_report(results, args.out_dir, len(train_records), len(val_records),
                 target_fps=args.target_fps, window_frames=window_frames)


if __name__ == "__main__":
    main()
