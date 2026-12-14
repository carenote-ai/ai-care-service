"""Production-grade Fall Detection State Machine (FSM) with Standing-Recovery Verification.

Solves the real-world event-detector gap:
  - AI model detects the 3-second *fall event*.
  - Once FALL_ALERT triggers, the alarm STAYS ACTIVE even if the person lies still,
    rolls over, or sits up on the floor (where the 3s event probability drops back to 0).
  - Alarm clears ONLY when the person genuinely stands back up (upright torso +
    extended legs + recovered hip elevation) continuously for `recovery_hold_sec`,
    OR when a caregiver calls `acknowledge()`.
  - If no recovery occurs within `emergency_sec`, escalates to EMERGENCY.
"""
from dataclasses import dataclass
import numpy as np


@dataclass
class FSMStatus:
    state: str                 # "NORMAL" | "FALL_ALERT" | "EMERGENCY"
    fall_type: str             # "Non-Fall" | "Front Fall" | "Back Fall" | "Side Fall"
    down_sec: float            # Seconds elapsed since fall alert triggered (0.0 if NORMAL)
    recovery_progress: float   # 0.0 ~ 1.0 progress toward confirmed standing recovery
    is_standing_now: bool      # Instantaneous standing check for debug/UI
    hit_streak: int


class FallStateMachine:
    def __init__(
        self,
        threshold: float = 0.79,
        consecutive_hits: int = 2,
        recovery_hold_sec: float = 2.5,
        emergency_sec: float = 10.0,
    ):
        self.threshold = threshold
        self.consecutive_hits = consecutive_hits
        self.recovery_hold_sec = recovery_hold_sec
        self.emergency_sec = emergency_sec

        self.state = "NORMAL"
        self.fall_type = "Non-Fall"
        self.hit_streak = 0
        self.alert_start_t: float | None = None
        self.recovery_start_t: float | None = None

        # Pre-fall standing posture baseline (updated slowly only while clearly standing in NORMAL)
        self.base_hip_y: float | None = None
        self.base_torso_len: float | None = None
        self.base_body_h: float | None = None

    def _analyze_posture(self, kpt: np.ndarray):
        """Return (is_standing, hip_y, torso_len, body_h) from a single (33, 4) MediaPipe frame."""
        # Key indices: 0=nose, 11/12=shoulders, 23/24=hips, 25/26=knees, 27/28=ankles
        sh_vis = min(kpt[11, 3], kpt[12, 3])
        hip_vis = min(kpt[23, 3], kpt[24, 3])
        if sh_vis < 0.35 or hip_vis < 0.35:
            return False, None, None, None

        sh_mid = 0.5 * (kpt[11, :2] + kpt[12, :2])
        hip_mid = 0.5 * (kpt[23, :2] + kpt[24, :2])

        # Image y increases downward: upright standing has hip_y > sh_y
        dy_torso = float(hip_mid[1] - sh_mid[1])
        dx_torso = float(hip_mid[0] - sh_mid[0])
        torso_len = float(np.hypot(dx_torso, dy_torso))
        if torso_len < 0.04:
            return False, None, None, None

        # 1) Torso must be upright (shoulders clearly above hips, tilt < ~38 deg)
        cos_upright = dy_torso / torso_len
        torso_upright = (dy_torso > 0.03) and (cos_upright > 0.78)

        # 2) Lower body must be extended vertically (rules out sitting on the floor!)
        ankle_vis = max(kpt[27, 3], kpt[28, 3])
        knee_vis = max(kpt[25, 3], kpt[26, 3])
        if ankle_vis >= 0.30:
            pts_a = [kpt[i, 1] for i in (27, 28) if kpt[i, 3] >= 0.30]
            ankle_y = float(np.mean(pts_a))
            leg_vertical_span = ankle_y - float(hip_mid[1])
            legs_extended = leg_vertical_span >= (0.75 * torso_len)
            body_h = ankle_y - float(sh_mid[1])
        elif knee_vis >= 0.35:
            pts_k = [kpt[i, 1] for i in (25, 26) if kpt[i, 3] >= 0.35]
            knee_y = float(np.mean(pts_k))
            legs_extended = (knee_y - float(hip_mid[1])) >= (0.45 * torso_len)
            body_h = (knee_y - float(sh_mid[1])) * 1.45
        else:
            legs_extended = False
            body_h = None

        # 3) Overall silhouette must be taller than wide (standing, not crouched/sitting)
        vis_mask = kpt[:, 3] > 0.35
        if vis_mask.sum() >= 6:
            xs = kpt[vis_mask, 0]
            ys = kpt[vis_mask, 1]
            w_box = float(xs.max() - xs.min())
            h_box = float(ys.max() - ys.min())
            tall_silhouette = h_box > max(0.15, w_box * 1.05)
        else:
            tall_silhouette = False

        # 4) Elevation check against pre-fall standing baseline (if available)
        # In image coords, lower on screen = larger y. Floor sitting has significantly larger hip_y.
        hip_y = float(hip_mid[1])
        elevation_ok = True
        if self.base_hip_y is not None and self.base_torso_len is not None:
            if hip_y > self.base_hip_y + 0.35 * self.base_torso_len:
                elevation_ok = False
        if self.base_body_h is not None and body_h is not None:
            if body_h < 0.72 * self.base_body_h:
                elevation_ok = False

        is_standing = torso_upright and legs_extended and tall_silhouette and elevation_ok
        return is_standing, hip_y, torso_len, body_h

    def update_ai_score(self, prob: float, pred_type: str, now_sec: float):
        """Called every time ONNX runs (e.g. every 5~15 frames)."""
        if prob >= self.threshold:
            self.hit_streak += 1
        else:
            self.hit_streak = 0

        if self.state == "NORMAL" and self.hit_streak >= self.consecutive_hits:
            self.state = "FALL_ALERT"
            self.fall_type = pred_type if pred_type != "Non-Fall" else "Fall"
            self.alert_start_t = now_sec
            self.recovery_start_t = None
        elif self.state in ("FALL_ALERT", "EMERGENCY") and prob >= self.threshold and pred_type != "Non-Fall":
            # Keep strongest fall type label if updated during active fall
            self.fall_type = pred_type
            self.recovery_start_t = None

    def update_frame(self, kpt: np.ndarray, now_sec: float) -> FSMStatus:
        """Called every video frame to track baseline, recovery, and emergency escalation."""
        is_standing, hip_y, torso_len, body_h = self._analyze_posture(kpt)

        if self.state == "NORMAL":
            # Update pre-fall standing baseline while clearly standing
            if is_standing and hip_y is not None and torso_len is not None:
                if self.base_hip_y is None:
                    self.base_hip_y = hip_y
                    self.base_torso_len = torso_len
                    self.base_body_h = body_h
                else:
                    alpha = 0.05
                    self.base_hip_y = (1 - alpha) * self.base_hip_y + alpha * hip_y
                    self.base_torso_len = (1 - alpha) * self.base_torso_len + alpha * torso_len
                    if body_h is not None and self.base_body_h is not None:
                        self.base_body_h = (1 - alpha) * self.base_body_h + alpha * body_h
            return FSMStatus("NORMAL", "Non-Fall", 0.0, 0.0, is_standing, self.hit_streak)

        # In FALL_ALERT or EMERGENCY: NEVER drop back unless genuinely standing for recovery_hold_sec
        down_sec = max(0.0, now_sec - (self.alert_start_t or now_sec))

        if is_standing:
            if self.recovery_start_t is None:
                self.recovery_start_t = now_sec
            held = now_sec - self.recovery_start_t
            rec_prog = min(1.0, held / max(0.1, self.recovery_hold_sec))
            if held >= self.recovery_hold_sec:
                # Confirmed standing recovery -> safely return to NORMAL
                self.state = "NORMAL"
                self.fall_type = "Non-Fall"
                self.alert_start_t = None
                self.recovery_start_t = None
                self.hit_streak = 0
                return FSMStatus("NORMAL", "Non-Fall", 0.0, 1.0, True, 0)
        else:
            self.recovery_start_t = None
            rec_prog = 0.0
            if down_sec >= self.emergency_sec:
                self.state = "EMERGENCY"

        return FSMStatus(self.state, self.fall_type, down_sec, rec_prog, is_standing, self.hit_streak)

    def acknowledge(self):
        """Manual caregiver / nurse alarm reset."""
        self.state = "NORMAL"
        self.fall_type = "Non-Fall"
        self.alert_start_t = None
        self.recovery_start_t = None
        self.hit_streak = 0
