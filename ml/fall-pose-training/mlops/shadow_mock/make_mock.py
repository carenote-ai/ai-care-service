"""섀도 판정 Job 연출 데이터: 손으로 만든 자세로 사건 7건을 만들어 shadow_mock 대역 표에 넣습니다(로컬 전용).

실제 사건 좌표(개인 관련 정보)를 쓰지 않습니다. 자세는 사람 모양을 흉내 낸 합성 값이라 학습 데이터와 분포가 다르므로,
모델 점수의 크기는 의미가 없고 배관(고르기·건너뛰기·쓰기·다시 돌리기)과 "넘어짐 > 앉기" 순서만 봅니다.

| 사건 | 형식 | 기대 |
|---|---|---|
| fall_15fps (클립 2개: 넘어짐·앉기) | v2 | 둘 다 판정, 높은 값을 씀 |
| sit_15fps | v2 | 판정, 진짜 모델이면 fall_15fps보다 낮음 |
| fall_10fps, fall_5fps | v2 | 건너뜀(LOW_FPS, 행으로 남김) |
| fall_v1 | v1(z 없음) | 건너뜀(NO_Z, 행으로 남김) |
| empty | v2, 사람 없음 | 건너뜀(NO_PERSON, 행으로 남김) |
| lying_to_fall | v2, start_type LYING_TO_FALL | 고르지 않음 |

사용: DB_URL=postgres://... python -m mlops.shadow_mock.make_mock   (ml/fall-pose-training 에서)
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

CLIP_SEC = 10.0
EVENT_SEC = 5.0  # 넘어진 때 앞 5초 + 뒤 5초 (#785)
MOTION_SEC = 0.8
SCALE = 0.6
PIVOT = np.array([0.35, 0.88])

# 서 있는 자세 [x, y] (MediaPipe 33관절 순서, packages/contracts skeleton.ts POSE_LANDMARKS)
_STAND = {
    0: (0.50, 0.20), 1: (0.505, 0.19), 2: (0.51, 0.19), 3: (0.515, 0.19), 4: (0.495, 0.19), 5: (0.49, 0.19), 6: (0.485, 0.19),
    7: (0.52, 0.20), 8: (0.48, 0.20), 9: (0.505, 0.215), 10: (0.495, 0.215),
    11: (0.54, 0.30), 12: (0.46, 0.30), 13: (0.56, 0.40), 14: (0.44, 0.40), 15: (0.565, 0.49), 16: (0.435, 0.49),
    17: (0.565, 0.51), 18: (0.435, 0.51), 19: (0.567, 0.51), 20: (0.433, 0.51), 21: (0.56, 0.505), 22: (0.44, 0.505),
    23: (0.53, 0.55), 24: (0.47, 0.55), 25: (0.53, 0.72), 26: (0.47, 0.72), 27: (0.53, 0.88), 28: (0.47, 0.88),
    29: (0.53, 0.89), 30: (0.47, 0.89), 31: (0.54, 0.90), 32: (0.46, 0.90),
}
_UPPER = [i for i in range(23)]  # 엉덩이 위
STAND = np.array([_STAND[i] for i in range(33)], dtype=np.float64)
STAND = (STAND - np.array([0.5, 0.88])) * SCALE + PIVOT  # 작게 줄여 누워도 화면 안에 있게
Z = np.linspace(-0.3, 0.1, 33)  # MediaPipe z처럼 0~1 밖·음수 값


def _ease(u: float) -> float:
    u = min(max(u, 0.0), 1.0)
    return u * u * (3 - 2 * u)


def _fall_pose(u: float) -> np.ndarray:
    th = np.deg2rad(85.0) * _ease(u)
    c, s = np.cos(th), np.sin(th)
    d = STAND - PIVOT
    # 발목 가운데를 축으로 오른쪽으로 쓰러짐(화면 y는 아래가 +)
    return PIVOT + np.stack([d[:, 0] * c - d[:, 1] * s, d[:, 0] * s + d[:, 1] * c], axis=1)


def _sit_pose(u: float) -> np.ndarray:
    k = _ease(u)
    p = STAND.copy()
    drop = 0.09 * k
    p[_UPPER, 1] += drop
    p[[23, 24], 1] += drop
    p[[25, 26], 0] += 0.05 * k
    p[[25, 26], 1] -= 0.02 * k
    return p


def make_clip(kind: str, fps: float, version: int = 2, seed: int = 0) -> dict:
    """kind: fall | sit | empty. 관절은 v2 [x, y, z, 신뢰도], v1 [x, y, 신뢰도]. 소수 넷째 자리로 반올림(감지 앱과 같음)."""
    rng = np.random.default_rng(seed)
    frames = []
    n = int(round(CLIP_SEC * fps))
    for k in range(n):
        t_ms = int(round(k * 1000.0 / fps))
        u = (t_ms / 1000.0 - (EVENT_SEC - MOTION_SEC)) / MOTION_SEC
        if kind == "empty":
            lm = [[0, 0, 0, 0] if version >= 2 else [0, 0, 0] for _ in range(33)]
            frames.append({"t": t_ms, "posture": "UNKNOWN", "lm": lm})
            continue
        xy = _fall_pose(u) if kind == "fall" else _sit_pose(u)
        xy = np.clip(xy + rng.normal(0, 0.003, xy.shape), 0, 1)
        z = Z + rng.normal(0, 0.01, 33)
        vis = np.clip(0.95 + rng.normal(0, 0.02, 33), 0, 1)
        if version >= 2:
            lm = [[round(float(a), 4) for a in (x, y, zz, v)] for (x, y), zz, v in zip(xy, z, vis)]
        else:
            lm = [[round(float(a), 4) for a in (x, y, v)] for (x, y), v in zip(xy, vis)]
        posture = "STANDING" if u < 1 else ("LYING" if kind == "fall" else "SITTING")
        frames.append({"t": t_ms, "posture": posture, "lm": lm})
    return {
        "device_id": f"5b000000-0000-4000-8000-{seed:012d}",
        "fps": int(round(fps)),
        "schema_version": version,
        "landmark_model": "mediapipe-pose-33",
        "frames": frames,
    }


def mock_incidents() -> list[dict]:
    base = datetime(2026, 12, 17, 0, 0, tzinfo=timezone.utc)

    def inc(n: int, name: str, clips: list[dict], label: tuple, start_type: str = "FALL", is_test: bool = True) -> dict:
        return {
            "incident_id": f"5a000000-0000-4000-8000-{n:012d}",
            "name": name,
            "start_type": start_type,
            "is_test": is_test,
            "label": label,  # (결과 분류, 오탐 사유, 종료 수단). 평가 Job 시험용
            "detected_at": base + timedelta(minutes=n),
            "clips": clips,
        }

    return [
        inc(1, "fall_15fps", [make_clip("fall", 15, seed=1), make_clip("sit", 15, seed=11)], ("REAL_FALL", None, "VISIT")),
        inc(2, "sit_15fps", [make_clip("sit", 15, seed=2)], ("FALSE_ALARM", "SIT_OR_LIE", "SCREEN_ONLY"), is_test=False),
        inc(3, "fall_10fps", [make_clip("fall", 10, seed=3)], ("REAL_FALL", None, "CALL_119")),
        inc(4, "fall_5fps", [make_clip("fall", 5, seed=4)], ("REAL_FALL", None, "PHONE")),
        inc(5, "fall_v1", [make_clip("fall", 15, version=1, seed=5)], ("FALSE_ALARM", "PICK_UP", "SCREEN_ONLY")),
        inc(6, "empty", [make_clip("empty", 15, seed=6)], ("FALSE_ALARM", "CAMERA_BLOCKED", "PHONE")),
        inc(7, "lying_to_fall", [make_clip("fall", 15, seed=7)], ("REAL_FALL", None, "VISIT"), start_type="LYING_TO_FALL"),
    ]


def load(conn, train_extra: int = 0) -> list[dict]:
    """대역 표를 새로 만들고 연출 사건을 넣음. train_extra 만큼 재학습 시험용 라벨 사건을 더함. 넣은 사건 목록을 돌려줌."""
    schema = (Path(__file__).with_name("schema.sql")).read_text(encoding="utf-8")
    rows = mock_incidents() + training_incidents(train_extra)
    with conn, conn.cursor() as cur:
        cur.execute(schema)
        for r in rows:
            cur.execute(
                "INSERT INTO shadow_mock.ml_shadow_incidents (incident_id, start_type, is_test, detected_at, clips) VALUES (%s, %s, %s, %s, %s)",
                (r["incident_id"], r["start_type"], r["is_test"], r["detected_at"], json.dumps(r["clips"])),
            )
            cur.execute(
                "INSERT INTO shadow_mock.ml_training_incidents"
                " (incident_id, recipient_key, start_type, is_test, score, clips, label, false_alarm_reason, close_method)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (r["incident_id"], r.get("recipient_key", "mock-recipient-0"), r["start_type"], r["is_test"],
                 r.get("score", 0.8), json.dumps(r["clips"]), *r["label"]),
            )
    return rows


def training_incidents(n: int, recipients: int = 10) -> list[dict]:
    """재학습 Job 시험용 라벨 사건 n건(넘어짐·앉기 번갈아, 대상자 recipients명에 나눔). 번호는 1000번부터."""
    base = datetime(2026, 12, 18, 0, 0, tzinfo=timezone.utc)
    rows = []
    for k in range(n):
        fall = k % 2 == 0
        rows.append({
            "incident_id": f"5a000000-0000-4000-8000-{1000 + k:012d}",
            "name": f"train_{'fall' if fall else 'sit'}_{k}",
            "recipient_key": f"mock-recipient-{k % recipients}",
            "start_type": "FALL",
            "is_test": True,
            "score": 0.8,
            "label": ("REAL_FALL", None, "VISIT") if fall else ("FALSE_ALARM", "SIT_OR_LIE", "SCREEN_ONLY"),
            "detected_at": base + timedelta(minutes=k),
            "clips": [make_clip("fall" if fall else "sit", 15, seed=1000 + k)],
        })
    return rows


def main() -> None:
    import psycopg2

    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("--train-extra", type=int, default=0, help="재학습 Job 시험용 라벨 사건 수(기본 0: 섀도 판정·평가 시험용 7건만)")
    a = p.parse_args()
    conn = psycopg2.connect(os.environ["DB_URL"])
    try:
        rows = load(conn, a.train_extra)
    finally:
        conn.close()
    for r in rows:
        print(f"{r['incident_id']}  {r['name']}")


if __name__ == "__main__":
    main()
