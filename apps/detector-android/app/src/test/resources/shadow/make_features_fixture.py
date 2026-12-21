"""ShadowFeaturesTest의 기대값을 만듭니다(이슈 #596 할 일 3번).

손으로 만든 작은 좌표(실제 좌표 아님)를 학습 코드 `ml/fall-pose-training/scripts/pose_features.py`의
`extract_features`에 넣어 나온 값을 features_fixture.json으로 씁니다. 좌표를 만드는 식은 ShadowFeaturesTest의 `fixtureWindow()`와 같습니다.

    uv run --with numpy python -I apps/detector-android/app/src/test/resources/shadow/make_features_fixture.py
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[7]
sys.path.insert(0, str(ROOT / "ml" / "fall-pose-training" / "scripts"))
import numpy as np  # noqa: E402
from pose_features import extract_features  # noqa: E402

FRAMES = 6
MISSING = 3  # 사람이 없는 프레임(관절 33개 모두 0)


def window() -> np.ndarray:
    kpts = np.zeros((FRAMES, 33, 4), dtype=np.float32)
    for t in range(FRAMES):
        if t == MISSING:
            continue
        for j in range(33):
            kpts[t, j, 0] = 0.30 + 0.010 * j + 0.020 * t
            kpts[t, j, 1] = 0.20 + 0.015 * j + 0.030 * t * (1 if t % 2 == 0 else -1)
            kpts[t, j, 2] = -0.10 + 0.005 * j - 0.010 * t
            kpts[t, j, 3] = ((j * 7 + t * 3) % 10) / 10.0
    return kpts


feats = extract_features(window())
out = Path(__file__).with_name("features_fixture.json")
out.write_text(json.dumps({"frames": FRAMES, "missing": MISSING, "expected": [round(float(v), 6) for v in feats.reshape(-1)]}) + "\n")
print(f"wrote {out} ({feats.shape})")
