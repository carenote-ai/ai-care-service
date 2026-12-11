"""Visual Real-Time Fall Detection Demo WITH Stateful Recovery FSM (CPU-Only).
Demonstrates:
  - Event detection (3s ONNX INT8 model)
  - Persistent FALL_ALERT even when person rolls over / sits on floor
  - Automatic EMERGENCY escalation when no standing recovery occurs
  - Zero false alarm on bed-lying Non-Fall clip
"""
import argparse
import collections
import json
import sys
import time
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import onnxruntime as ort
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from fall_state_machine import FSMStatus, FallStateMachine
from pose_features import WINDOW_FRAMES, extract_features

CAT_LABELS = ["Non-Fall", "Front Fall", "Back Fall", "Side Fall"]
GT_KR_TO_EN = {
    "비낙상": "Non-Fall",
    "전면낙상": "Front Fall",
    "후면낙상": "Back Fall",
    "측면낙상": "Side Fall",
}

POSE_EDGES = [
    (11, 12), (11, 23), (12, 24), (23, 24),
    (11, 13), (13, 15), (12, 14), (14, 16),
    (23, 25), (25, 27), (27, 29), (27, 31),
    (24, 26), (26, 28), (28, 30), (28, 32),
    (0, 11), (0, 12),
]


def draw_skeleton(frame: np.ndarray, kpt: np.ndarray, state: str):
    h, w = frame.shape[:2]
    if state == "EMERGENCY":
        bone_color, joint_color = (20, 20, 255), (0, 230, 255)
    elif state == "FALL_ALERT":
        bone_color, joint_color = (0, 140, 255), (0, 240, 255)
    else:
        bone_color, joint_color = (0, 235, 160), (255, 230, 60)

    for a, b in POSE_EDGES:
        if kpt[a, 3] > 0.35 and kpt[b, 3] > 0.35:
            p1 = (int(kpt[a, 0] * w), int(kpt[a, 1] * h))
            p2 = (int(kpt[b, 0] * w), int(kpt[b, 1] * h))
            cv2.line(frame, p1, p2, bone_color, 2, cv2.LINE_AA)
    for idx in (0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32):
        if kpt[idx, 3] > 0.35:
            p = (int(kpt[idx, 0] * w), int(kpt[idx, 1] * h))
            cv2.circle(frame, p, 4, joint_color, -1, cv2.LINE_AA)


def draw_hud(
    frame: np.ndarray,
    clip_id: str,
    gt_label: str,
    gt_range_30fps: tuple[int, int],
    step_idx: int,
    total_steps: int,
    prob: float,
    st: FSMStatus,
    warming: bool,
    infer_ms: float,
    prob_history: list[float],
    threshold: float,
):
    h, w = frame.shape[:2]
    overlay = frame.copy()

    banner_h = 58
    if st.state == "EMERGENCY":
        banner_col = (15, 15, 175)
    elif st.state == "FALL_ALERT":
        banner_col = (15, 85, 180)
    else:
        banner_col = (24, 28, 36)
    cv2.rectangle(overlay, (0, 0), (w, banner_h), banner_col, -1)
    cv2.addWeighted(overlay, 0.80, frame, 0.20, 0, frame)

    # Border highlight for active alarm states
    if st.state == "EMERGENCY":
        # Pulsing bright red border
        thick = 7 if (step_idx // 6) % 2 == 0 else 4
        cv2.rectangle(frame, (2, 2), (w - 3, h - 3), (20, 20, 255), thick)
    elif st.state == "FALL_ALERT":
        cv2.rectangle(frame, (2, 2), (w - 3, h - 3), (0, 145, 255), 5)

    # Left status headline
    if warming and st.state == "NORMAL":
        status_txt = f"BUFFERING ({step_idx}/{WINDOW_FRAMES})"
        status_col = (190, 210, 230)
    elif st.state == "EMERGENCY":
        status_txt = f"EMERGENCY! [{st.fall_type}] DOWN {st.down_sec:.1f}s"
        status_col = (120, 235, 255)
    elif st.state == "FALL_ALERT":
        status_txt = f"FALL ALERT [{st.fall_type}] DOWN {st.down_sec:.1f}s"
        status_col = (140, 245, 255)
    else:
        status_txt = "NORMAL (Monitoring)"
        status_col = (100, 255, 150)

    cv2.putText(frame, status_txt, (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.60, status_col, 2, cv2.LINE_AA)

    posture_txt = "Standing" if st.is_standing_now else "Not Standing"
    sub_txt = f"{clip_id} | GT: {gt_label} | Posture: {posture_txt} | {infer_ms:.2f}ms"
    cv2.putText(frame, sub_txt, (12, 47), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (230, 230, 230), 1, cv2.LINE_AA)

    # Right event-probability bar
    bar_x, bar_y, bar_w, bar_h = w - 156, 12, 144, 15
    cv2.rectangle(frame, (bar_x, bar_y), (bar_x + bar_w, bar_y + bar_h), (55, 60, 70), -1)
    fill_w = int(bar_w * np.clip(prob, 0.0, 1.0))
    fill_col = (40, 60, 255) if prob >= threshold else (60, 215, 120)
    if fill_w > 0:
        cv2.rectangle(frame, (bar_x, bar_y), (bar_x + fill_w, bar_y + bar_h), fill_col, -1)
    th_x = bar_x + int(bar_w * threshold)
    cv2.line(frame, (th_x, bar_y - 2), (th_x, bar_y + bar_h + 2), (255, 255, 255), 2)
    cv2.putText(
        frame,
        f"3s Event Prob: {prob*100:4.1f}%",
        (bar_x - 2, 47),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.41,
        (240, 240, 240),
        1,
        cv2.LINE_AA,
    )

    # Bottom-left persistent alarm badge when FALL_ALERT or EMERGENCY is held
    if st.state in ("FALL_ALERT", "EMERGENCY"):
        badge_txt = "NO STANDING RECOVERY - ALARM HELD" if st.state == "EMERGENCY" else "AWAITING STANDING RECOVERY..."
        cv2.rectangle(frame, (10, h - 34), (305, h - 10), banner_col, -1)
        cv2.rectangle(frame, (10, h - 34), (305, h - 10), (140, 230, 255), 1)
        cv2.putText(frame, badge_txt, (18, h - 17), cv2.FONT_HERSHEY_SIMPLEX, 0.43, (255, 255, 255), 1, cv2.LINE_AA)

    # Bottom-right sparkline
    gx, gy, gw, gh = w - 224, h - 76, 214, 66
    ov2 = frame.copy()
    cv2.rectangle(ov2, (gx, gy), (gx + gw, gy + gh), (18, 22, 28), -1)
    cv2.addWeighted(ov2, 0.72, frame, 0.28, 0, frame)
    cv2.rectangle(frame, (gx, gy), (gx + gw, gy + gh), (90, 100, 115), 1)

    gs, ge = gt_range_30fps
    if ge > gs and total_steps > 0:
        x1 = gx + int(gw * gs / total_steps)
        x2 = gx + int(gw * ge / total_steps)
        ov3 = frame.copy()
        cv2.rectangle(ov3, (x1, gy + 1), (max(x1 + 2, x2), gy + gh - 1), (0, 140, 255), -1)
        cv2.addWeighted(ov3, 0.30, frame, 0.70, 0, frame)

    ty = gy + gh - int(gh * threshold)
    cv2.line(frame, (gx + 1, ty), (gx + gw - 1, ty), (180, 180, 180), 1, cv2.LINE_AA)

    if len(prob_history) > 1 and total_steps > 0:
        pts = [
            [gx + int(gw * i / max(1, total_steps - 1)), gy + gh - 2 - int((gh - 4) * np.clip(p, 0.0, 1.0))]
            for i, p in enumerate(prob_history)
        ]
        cv2.polylines(frame, [np.array(pts, dtype=np.int32).reshape(-1, 1, 2)], False, (80, 230, 255), 2, cv2.LINE_AA)

    cv2.putText(frame, "3s Event Prob (Orange=GT)", (gx + 5, gy + 12), cv2.FONT_HERSHEY_SIMPLEX, 0.34, (200, 205, 215), 1, cv2.LINE_AA)


def process_clip(
    mp4_path: Path,
    json_path: Path | None,
    ort_sess: ort.InferenceSession,
    pose_model_path: Path,
    out_mp4: Path,
    threshold: float = 0.79,
    consecutive: int = 2,
    infer_every: int = 5,
    emergency_sec: float = 3.0,
    recovery_sec: float = 2.5,
    out_w: int = 640,
    out_h: int = 360,
):
    gt_label = "Unknown"
    gt_range_60 = (0, 0)
    if json_path and json_path.exists():
        d = json.loads(json_path.read_text(encoding="utf-8", errors="replace"))
        si = d.get("scene_info", {})
        sd = d.get("sensordata", {})
        gt_label = GT_KR_TO_EN.get(si.get("scene_cat_name", ""), si.get("scene_cat_name", "Unknown"))
        gt_range_60 = (int(sd.get("fall_start_frame", 0) or 0), int(sd.get("fall_end_frame", 0) or 0))
    gt_range_30 = (gt_range_60[0] // 2, gt_range_60[1] // 2)

    cap = cv2.VideoCapture(str(mp4_path))
    src_fps = cap.get(cv2.CAP_PROP_FPS) or 60.0
    stride = 2 if src_fps >= 45 else 1
    out_fps = src_fps / stride
    total_src = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 600)
    total_steps = max(1, total_src // stride)

    pose_opts = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=str(pose_model_path)),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
        min_pose_detection_confidence=0.5,
        min_pose_presence_confidence=0.5,
        min_tracking_confidence=0.5,
    )

    in_name = ort_sess.get_inputs()[0].name
    writer = cv2.VideoWriter(str(out_mp4), cv2.VideoWriter_fourcc(*"avc1"), out_fps, (out_w, out_h))
    if not writer.isOpened():
        writer = cv2.VideoWriter(str(out_mp4), cv2.VideoWriter_fourcc(*"mp4v"), out_fps, (out_w, out_h))

    fsm = FallStateMachine(
        threshold=threshold,
        consecutive_hits=consecutive,
        recovery_hold_sec=recovery_sec,
        emergency_sec=emergency_sec,
    )
    buf = collections.deque(maxlen=WINDOW_FRAMES)
    prob_history = []
    frames_out = []
    first_alert_sec = None
    first_emergency_sec = None
    max_prob = 0.0
    cur_prob = 0.0
    cur_ms = 0.0
    infer_times = []
    final_status = None

    raw_idx = 0
    step_idx = 0
    prev_ts = -1

    with vision.PoseLandmarker.create_from_options(pose_opts) as landmarker:
        while True:
            if stride > 1 and (raw_idx % stride != 0):
                if not cap.grab():
                    break
                raw_idx += 1
                continue
            ret, frame = cap.read()
            if not ret:
                break

            small = cv2.resize(frame, (out_w, out_h), interpolation=cv2.INTER_LINEAR)
            now_sec = raw_idx / src_fps
            ts_ms = int(now_sec * 1000.0)
            if ts_ms <= prev_ts:
                ts_ms = prev_ts + 1
            prev_ts = ts_ms

            rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB)
            res = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), ts_ms)

            kpt = np.zeros((33, 4), dtype=np.float32)
            if res.pose_landmarks:
                for i, lm in enumerate(res.pose_landmarks[0]):
                    kpt[i] = (lm.x, lm.y, lm.z, lm.visibility)
            buf.append(kpt)

            warming = len(buf) < WINDOW_FRAMES
            if not warming and (step_idx % infer_every == 0 or len(buf) == WINDOW_FRAMES):
                t0 = time.perf_counter()
                feats = extract_features(np.stack(buf, axis=0))[None, :, :]
                fl, tl = ort_sess.run(None, {in_name: feats})
                cur_ms = (time.perf_counter() - t0) * 1000.0
                infer_times.append(cur_ms)
                cur_prob = float(1.0 / (1.0 + np.exp(-fl[0])))
                cur_type = CAT_LABELS[int(np.argmax(tl[0]))]
                max_prob = max(max_prob, cur_prob)
                fsm.update_ai_score(cur_prob, cur_type, now_sec)

            st = fsm.update_frame(kpt, now_sec)
            final_status = st
            if st.state == "FALL_ALERT" and first_alert_sec is None:
                first_alert_sec = round(now_sec, 2)
            if st.state == "EMERGENCY" and first_emergency_sec is None:
                first_emergency_sec = round(now_sec, 2)

            prob_history.append(cur_prob)
            draw_skeleton(small, kpt, st.state)
            draw_hud(
                small, mp4_path.stem, gt_label, gt_range_30, step_idx, total_steps,
                cur_prob, st, warming, cur_ms, prob_history, threshold,
            )
            writer.write(small)
            frames_out.append(small)

            raw_idx += 1
            step_idx += 1

    cap.release()
    writer.release()

    # Capture final frame (t=10s) to prove alarm STAYED active even after rolling/sitting!
    end_frame = frames_out[-1].copy() if frames_out else None

    return {
        "clip_id": mp4_path.stem,
        "gt_label": gt_label,
        "gt_fall_sec": (round(gt_range_60[0] / 60.0, 2), round(gt_range_60[1] / 60.0, 2)),
        "final_state_at_10s": final_status.state if final_status else "NORMAL",
        "pred_type": final_status.fall_type if final_status else "Non-Fall",
        "first_alert_sec": first_alert_sec,
        "first_emergency_sec": first_emergency_sec,
        "final_down_sec": round(final_status.down_sec, 2) if final_status else 0.0,
        "max_event_prob": round(max_prob, 4),
        "avg_onnx_ms": round(float(np.mean(infer_times)), 3) if infer_times else 0.0,
        "out_mp4": str(out_mp4),
        "frames": frames_out,
        "end_frame": end_frame,
        "fps": out_fps,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sample-dir", required=True, type=Path)
    parser.add_argument("--onnx", required=True, type=Path)
    parser.add_argument("--pose-model", required=True, type=Path)
    parser.add_argument("--out-dir", required=True, type=Path)
    parser.add_argument("--cam", default="C1")
    parser.add_argument("--threshold", default=0.79, type=float)
    parser.add_argument("--emergency-sec", default=3.0, type=float)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    ort_sess = ort.InferenceSession(str(args.onnx), sess_options=so, providers=["CPUExecutionProvider"])

    all_mp4s = sorted(args.sample_dir.rglob(f"*_{args.cam}.mp4"))
    order_key = lambda p: (0 if "/FY/" in str(p) else 1 if "/BY/" in str(p) else 2 if "/SY/" in str(p) else 3, p.name)
    all_mp4s.sort(key=order_key)
    selected = all_mp4s[:4]
    print(f"Running FSM real-time CPU demo on {len(selected)} clips (emergency_sec={args.emergency_sec}s)...")

    results = []
    for mp4 in selected:
        json_matches = list(args.sample_dir.rglob(f"{mp4.stem}.json"))
        vid_json = next((j for j in json_matches if "_I0" not in j.stem), None)
        out_mp4 = args.out_dir / f"demo_fsm_{mp4.stem}.mp4"
        res = process_clip(
            mp4, vid_json, ort_sess, args.pose_model, out_mp4,
            threshold=args.threshold, emergency_sec=args.emergency_sec,
        )
        print(
            f"  [{res['clip_id']}] GT={res['gt_label']:10s} "
            f"| alert={res['first_alert_sec']}s | emerg={res['first_emergency_sec']}s "
            f"| FINAL@10s={res['final_state_at_10s']:10s} ({res['pred_type']:10s}, down={res['final_down_sec']}s)"
        )
        results.append(res)

    if len(results) == 4:
        max_len = max(len(r["frames"]) for r in results)
        grid_mp4 = args.out_dir / "demo_2x2_fsm_all4classes.mp4"
        gw = cv2.VideoWriter(str(grid_mp4), cv2.VideoWriter_fourcc(*"avc1"), results[0]["fps"], (1280, 720))
        if not gw.isOpened():
            gw = cv2.VideoWriter(str(grid_mp4), cv2.VideoWriter_fourcc(*"mp4v"), results[0]["fps"], (1280, 720))
        for i in range(max_len):
            fs = [r["frames"][min(i, len(r["frames"]) - 1)] for r in results]
            gw.write(np.vstack([np.hstack([fs[0], fs[1]]), np.hstack([fs[2], fs[3]])]))
        gw.release()
        print(f"Saved FSM 2x2 showcase video: {grid_mp4}")

        end_img = np.vstack([
            np.hstack([results[0]["end_frame"], results[1]["end_frame"]]),
            np.hstack([results[2]["end_frame"], results[3]["end_frame"]]),
        ])
        img_path = args.out_dir / "demo_2x2_fsm_end10s.png"
        cv2.imwrite(str(img_path), end_img)
        print(f"Saved FSM end-of-clip (t=10s) snapshot: {img_path}")

    summary = [{k: v for k, v in r.items() if k not in ("frames", "end_frame")} for r in results]
    (args.out_dir / "demo_fsm_summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
