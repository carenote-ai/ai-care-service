"""CPU-only Real-Time Fall Detection Inference with Stateful Recovery Check (FSM).
Runs at 30+ FPS on a laptop, Raspberry Pi, or edge device with ZERO GPU required.

States:
  NORMAL     -> monitoring
  FALL_ALERT -> fall detected; stays active even if person rolls/sits on floor!
                Only clears after continuous upright standing recovery (`--recovery-sec`)
                or manual reset (press 'r').
  EMERGENCY  -> no standing recovery for `--emergency-sec` seconds after fall.
"""
import argparse
import collections
import time
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import onnxruntime as ort
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

from fall_state_machine import FallStateMachine
from pose_features import WINDOW_FRAMES, extract_features

CAT_LABELS = ["Non-Fall", "Front Fall", "Back Fall", "Side Fall"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default="0", help="Webcam index (0) or video file path")
    parser.add_argument("--onnx", required=True, type=Path, help="Path to *_fp32.onnx or *_int8.onnx")
    parser.add_argument("--pose-model", required=True, type=Path, help="Path to pose_landmarker_lite/full.task")
    parser.add_argument("--threshold", default=0.79, type=float, help="Fall probability threshold (optimal=0.79)")
    parser.add_argument("--consecutive", default=2, type=int, help="Consecutive hits to trigger FALL_ALERT")
    parser.add_argument("--infer-every", default=10, type=int, help="Run ONNX every N frames (10 = 0.33s @ 30fps)")
    parser.add_argument("--recovery-sec", default=2.5, type=float, help="Continuous upright standing sec to clear alarm")
    parser.add_argument("--emergency-sec", default=10.0, type=float, help="Unrecovered down sec to escalate to EMERGENCY")
    parser.add_argument("--no-display", action="store_true", help="Headless mode (no GUI window)")
    args = parser.parse_args()

    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    ort_sess = ort.InferenceSession(str(args.onnx), sess_options=so, providers=["CPUExecutionProvider"])
    in_name = ort_sess.get_inputs()[0].name

    src = int(args.source) if args.source.isdigit() else args.source
    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        raise RuntimeError(f"Cannot open video source: {args.source}")

    pose_opts = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=str(args.pose_model)),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
        min_pose_detection_confidence=0.5,
        min_pose_presence_confidence=0.5,
        min_tracking_confidence=0.5,
    )

    fsm = FallStateMachine(
        threshold=args.threshold,
        consecutive_hits=args.consecutive,
        recovery_hold_sec=args.recovery_sec,
        emergency_sec=args.emergency_sec,
    )
    buf = collections.deque(maxlen=WINDOW_FRAMES)
    fall_prob = 0.0
    infer_ms = 0.0
    frame_idx = 0
    t_start = time.perf_counter()

    with vision.PoseLandmarker.create_from_options(pose_opts) as landmarker:
        while True:
            ret, frame = cap.read()
            if not ret:
                break

            h, w = frame.shape[:2]
            small = cv2.resize(frame, (640, int(round(h * 640 / w)))) if w > 640 else frame

            now_sec = (time.perf_counter() - t_start) if isinstance(src, int) else (frame_idx / 30.0)
            ts_ms = int(now_sec * 1000.0)
            rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB)
            res = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), ts_ms)

            kpt = np.zeros((33, 4), dtype=np.float32)
            if res.pose_landmarks:
                for i, lm in enumerate(res.pose_landmarks[0]):
                    kpt[i] = (lm.x, lm.y, lm.z, lm.visibility)
            buf.append(kpt)
            frame_idx += 1

            if len(buf) == WINDOW_FRAMES and (frame_idx % args.infer_every == 0):
                t0 = time.perf_counter()
                feats = extract_features(np.stack(buf, axis=0))[None, :, :]
                fl, tl = ort_sess.run(None, {in_name: feats})
                infer_ms = (time.perf_counter() - t0) * 1000.0
                fall_prob = float(1.0 / (1.0 + np.exp(-fl[0])))
                pred_type = CAT_LABELS[int(np.argmax(tl[0]))]
                fsm.update_ai_score(fall_prob, pred_type, now_sec)

            st = fsm.update_frame(kpt, now_sec)
            if frame_idx % args.infer_every == 0:
                print(
                    f"t={now_sec:5.1f}s | state={st.state:10s} | type={st.fall_type:10s} "
                    f"| down={st.down_sec:4.1f}s | ai_prob={fall_prob:.3f} | standing={st.is_standing_now} | onnx={infer_ms:.2f}ms"
                )

            if not args.no_display:
                if st.state == "EMERGENCY":
                    color = (0, 0, 255)
                    txt = f"EMERGENCY! [{st.fall_type}] DOWN {st.down_sec:.1f}s (r=reset)"
                elif st.state == "FALL_ALERT":
                    color = (0, 120, 255)
                    txt = f"FALL ALERT [{st.fall_type}] DOWN {st.down_sec:.1f}s (r=reset)"
                else:
                    color = (0, 220, 0)
                    txt = f"NORMAL | AI prob={fall_prob:.2f} | ONNX {infer_ms:.1f}ms"
                cv2.putText(small, txt, (14, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.72, color, 2)
                cv2.imshow("Edge Fall Detection (FSM)", small)
                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    break
                if key == ord("r"):
                    fsm.acknowledge()

    cap.release()
    if not args.no_display:
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
