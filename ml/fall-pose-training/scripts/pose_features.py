"""Shared pure-NumPy feature extraction for training and edge real-time inference.
Guarantees zero train-inference skew.
"""
import numpy as np

# 17 core MediaPipe Pose landmarks (excludes noisy face/finger points)
CORE_IDX = np.array([0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32], dtype=np.int64)

# Left/Right swap pairs inside the 17-joint core array (for horizontal flip augmentation)
LR_SWAP_CORE = [
    (1, 2),   # shoulders 11 <-> 12
    (3, 4),   # elbows    13 <-> 14
    (5, 6),   # wrists    15 <-> 16
    (7, 8),   # hips      23 <-> 24
    (9, 10),  # knees     25 <-> 26
    (11, 12), # ankles    27 <-> 28
    (13, 14), # heels     29 <-> 30
    (15, 16), # feet      31 <-> 32
]

WINDOW_FRAMES = 90   # 3.0 seconds @ 30 FPS
FEATURE_DIM = 110    # 17*4 (norm xyz+vis) + 17*2 (vel dx,dy) + 8 (global kinematics)


def extract_features(kpts_window: np.ndarray) -> np.ndarray:
    """Convert raw MediaPipe sequence (T, 33, 4) -> normalized feature tensor (T, 110) float32.
    Input kpts_window: (T, 33, 4) with [x, y, z, visibility] in [0, 1].
    """
    T = kpts_window.shape[0]
    core = kpts_window[:, CORE_IDX, :].astype(np.float32)  # (T, 17, 4)
    xyz = core[:, :, :3]                                   # (T, 17, 3)
    vis = np.clip(core[:, :, 3:4], 0.0, 1.0)               # (T, 17, 1)

    # Mask undetected frames cleanly
    valid_frame = (vis.max(axis=1, keepdims=True) > 0.05).astype(np.float32)  # (T, 1, 1)

    # Hip midpoint (core idx 7=L_hip, 8=R_hip) and shoulder midpoint (core idx 1=L_sh, 2=R_sh)
    hip_mid = 0.5 * (xyz[:, 7, :] + xyz[:, 8, :])          # (T, 3)
    sh_mid = 0.5 * (xyz[:, 1, :] + xyz[:, 2, :])           # (T, 3)
    head = xyz[:, 0, :]                                    # (T, 3)

    # Torso scale (2D shoulder-hip length), robust floor to avoid division spikes
    torso_vec = sh_mid[:, :2] - hip_mid[:, :2]             # (T, 2)
    torso_len = np.linalg.norm(torso_vec, axis=-1, keepdims=True)  # (T, 1)
    # Use clip-median torso scale so scale does not collapse when person leans toward camera
    valid_lens = torso_len[torso_len[:, 0] > 0.03]
    scale = float(np.median(valid_lens)) if len(valid_lens) > 0 else 0.2
    scale = max(scale, 0.05)

    # Hip-centered, torso-normalized coordinates
    norm_xyz = (xyz - hip_mid[:, None, :]) / scale         # (T, 17, 3)
    norm_xyz = np.clip(norm_xyz, -5.0, 5.0) * valid_frame

    # Frame-to-frame velocity (dx, dy) in normalized space
    vel_xy = np.zeros((T, 17, 2), dtype=np.float32)
    if T > 1:
        vel_xy[1:] = norm_xyz[1:, :, :2] - norm_xyz[:-1, :, :2]
        # Zero out velocity across missing frames
        both_valid = valid_frame[1:] * valid_frame[:-1]
        vel_xy[1:] *= both_valid
    vel_xy = np.clip(vel_xy, -3.0, 3.0)

    # Global kinematic descriptors (8 channels)
    hip_y = hip_mid[:, 1]                                  # (T,)
    head_y = head[:, 1]                                    # (T,)
    d_hip_y = np.zeros(T, dtype=np.float32)
    d2_hip_y = np.zeros(T, dtype=np.float32)
    d_head_y = np.zeros(T, dtype=np.float32)
    if T > 1:
        d_hip_y[1:] = (hip_y[1:] - hip_y[:-1]) / scale
        d_head_y[1:] = (head_y[1:] - head_y[:-1]) / scale
    if T > 2:
        d2_hip_y[2:] = d_hip_y[2:] - d_hip_y[1:-1]

    # Torso orientation (sin, cos relative to vertical)
    tv_norm = np.maximum(torso_len[:, 0], 1e-4)
    sin_tilt = torso_vec[:, 0] / tv_norm
    cos_tilt = torso_vec[:, 1] / tv_norm

    # Bounding-box aspect ratio (width / height) of core landmarks
    xs = xyz[:, :, 0]
    ys = xyz[:, :, 1]
    w_box = np.maximum(xs.max(axis=1) - xs.min(axis=1), 1e-3)
    h_box = np.maximum(ys.max(axis=1) - ys.min(axis=1), 1e-3)
    aspect = np.clip(w_box / h_box, 0.0, 5.0)

    glob = np.stack([
        hip_y,
        np.clip(d_hip_y, -3.0, 3.0),
        np.clip(d2_hip_y, -3.0, 3.0),
        head_y,
        np.clip(d_head_y, -3.0, 3.0),
        sin_tilt,
        cos_tilt,
        aspect,
    ], axis=-1).astype(np.float32) * valid_frame[:, 0, :]  # (T, 8)

    feats = np.concatenate([
        norm_xyz.reshape(T, 51),
        vis.reshape(T, 17),
        vel_xy.reshape(T, 34),
        glob,
    ], axis=-1).astype(np.float32)  # (T, 110)

    return np.nan_to_num(feats, nan=0.0, posinf=0.0, neginf=0.0)


def augment_raw_window(kpts: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Edge-realistic augmentation on raw (T, 33, 4) window."""
    out = kpts.copy()
    T = out.shape[0]

    # 1. Horizontal flip (50%)
    if rng.random() < 0.5:
        out[:, :, 0] = np.where(out[:, :, 3] > 0.05, 1.0 - out[:, :, 0], 0.0)
        # Swap MediaPipe L/R pairs
        mp_pairs = [(1,4),(2,5),(3,6),(7,8),(9,10),(11,12),(13,14),(15,16),
                    (17,18),(19,20),(21,22),(23,24),(25,26),(27,28),(29,30),(31,32)]
        for a, b in mp_pairs:
            tmp = out[:, a, :].copy()
            out[:, a, :] = out[:, b, :]
            out[:, b, :] = tmp

    # 2. Small camera roll jitter (+-8 deg) simulating tilted phone/webcam
    if rng.random() < 0.5:
        angle = rng.uniform(-8.0, 8.0) * (np.pi / 180.0)
        ca, sa = np.cos(angle), np.sin(angle)
        cx, cy = out[:, :, 0] - 0.5, out[:, :, 1] - 0.5
        nx = cx * ca - cy * sa + 0.5
        ny = cx * sa + cy * ca + 0.5
        mask = out[:, :, 3] > 0.05
        out[:, :, 0] = np.where(mask, nx, 0.0)
        out[:, :, 1] = np.where(mask, ny, 0.0)

    # 3. Smartphone / Lite model coordinate jitter
    if rng.random() < 0.7:
        sigma = rng.uniform(0.003, 0.018)
        noise = rng.normal(0.0, sigma, size=(T, 33, 3)).astype(np.float32)
        mask = (out[:, :, 3:4] > 0.05).astype(np.float32)
        out[:, :, :3] += noise * mask

    # 4. Simulate edge FPS drop (randomly repeat previous frame 5~20% of time)
    if rng.random() < 0.5 and T > 4:
        drop_p = rng.uniform(0.05, 0.22)
        drops = rng.random(T) < drop_p
        for t in range(1, T):
            if drops[t]:
                out[t] = out[t - 1]

    # 5. Random joint occlusion (1~3 joints occluded for a short span, scaled proportionally to T)
    if rng.random() < 0.4 and T >= 3:
        n_j = int(rng.integers(1, 4))
        joints = rng.choice(CORE_IDX, size=n_j, replace=False)
        margin = max(1, round(15 * T / 90))
        min_span = max(1, round(5 * T / 90))
        max_span = max(min_span + 1, round(30 * T / 90))
        t0 = int(rng.integers(0, max(1, T - margin)))
        hi_span = min(max_span, T - t0 + 1)
        if hi_span > min_span:
            span = int(rng.integers(min_span, hi_span))
        else:
            span = min(min_span, T - t0)
        out[t0:t0 + span, joints, :] = 0.0

    return out
