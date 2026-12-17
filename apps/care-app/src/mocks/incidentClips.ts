// mock 사건의 낙상 전후 10초 좌표(가상 값). 서 있다가 5초쯤 넘어져 눕는 움직임을 만듭니다(넘어진 때 앞 5초 + 뒤 5초, #785). 서버(#130)가 붙으면 `src/mocks/`와 함께 지웁니다.
import type { IncidentClipsResponse } from "@ai-care/contracts";

const FPS = 10;

/** MediaPipe 33개 관절의 서 있는 모양 `[x, y]` */
const STANDING: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.2], [0.51, 0.19], [0.52, 0.19], [0.53, 0.19], [0.49, 0.19], [0.48, 0.19], [0.47, 0.19], [0.55, 0.2], [0.45, 0.2], [0.52, 0.23], [0.48, 0.23],
  [0.59, 0.31], [0.41, 0.31], [0.63, 0.43], [0.37, 0.43], [0.65, 0.54], [0.35, 0.54], [0.66, 0.57], [0.34, 0.57], [0.65, 0.57], [0.35, 0.57], [0.64, 0.55], [0.36, 0.55],
  [0.55, 0.55], [0.45, 0.55], [0.56, 0.7], [0.44, 0.7], [0.57, 0.84], [0.43, 0.84], [0.56, 0.86], [0.44, 0.86], [0.6, 0.87], [0.4, 0.87],
];

/** `progress` 0은 서 있음, 1은 발목을 축으로 옆으로 누움 */
function pose(progress: number): Array<[number, number, number]> {
  const angle = (progress * Math.PI) / 2;
  const [cx, cy] = [0.5, 0.85];
  return STANDING.map(([x, y]) => {
    const dx = (x - cx) * 0.75;
    const dy = y - cy;
    const rx = dx * Math.cos(angle) - dy * Math.sin(angle);
    const ry = dx * Math.sin(angle) + dy * Math.cos(angle);
    return [Math.min(1, Math.max(0, cx - 0.3 * progress + rx / 0.75)), Math.min(1, Math.max(0, cy + ry)), 0.9];
  });
}

export function mockClips(cameras: ReadonlyArray<{ deviceId: string; label: string }>, startAt: string): IncidentClipsResponse["clips"] {
  const frames = Array.from({ length: 10 * FPS }, (_, i) => {
    const progress = Math.min(1, Math.max(0, (i / FPS - 4) / 1.5));
    return { t: (i * 1000) / FPS, posture: progress < 0.5 ? ("STANDING" as const) : ("LYING" as const), lm: pose(progress) };
  });
  return cameras.map((camera, index) => ({ deviceId: camera.deviceId, label: camera.label, isDetected: index === 0, fps: FPS, startAt, frames }));
}
