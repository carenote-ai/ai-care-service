import { useEffect, useState } from "react";
import { Button } from "./Button.js";
import { Tabs } from "./Tabs.js";

/** 관절 하나 `[x, y, 신뢰도]`. 좌표는 카메라 화면 기준 0~1. */
export type SkeletonJoint = readonly [number, number, number];
export type SkeletonPlayerFrame = {
  /** 클립 시작부터 지난 밀리초 */
  t: number;
  /** MediaPipe Pose 33개 관절(순서는 contracts의 `POSE_LANDMARKS`) */
  lm: ReadonlyArray<SkeletonJoint>;
};
export type SkeletonPlayerClip = {
  /** 카메라 구분 값 */
  id: string;
  /** 카메라 탭 이름 */
  label: string;
  /** 초당 프레임 수. 마지막 프레임을 보이는 길이와 화면을 고치는 간격에 씁니다. */
  fps: number;
  frames: ReadonlyArray<SkeletonPlayerFrame>;
};
export type SkeletonPlayerProps = {
  /** 화면 읽기 이름. 예: "낙상 직전 10초" */
  label: string;
  /** 첫 번째가 처음에 보이는 카메라입니다. */
  clips: ReadonlyArray<SkeletonPlayerClip>;
};

/** MediaPipe Pose의 관절 연결. 감지 폰 화면(`SkeletonOverlayView`)이 쓰는 `POSE_LANDMARKS`와 같은 선입니다. */
const CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8], [9, 10],
  [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19],
  [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [24, 26], [25, 27], [26, 28], [27, 29], [28, 30], [29, 31], [30, 32], [27, 31], [28, 32],
];

// 좌표에 화면 비율이 없어 세로로 세운 4:3 카메라(3:4)로 그립니다.
const VIEW_WIDTH = 75;
const VIEW_HEIGHT = 100;

const frameMs = (clip: SkeletonPlayerClip) => 1000 / clip.fps;

function Stage({ clip, positionMs }: { clip: SkeletonPlayerClip; positionMs: number }) {
  let frame = clip.frames[0];
  for (const next of clip.frames) {
    if (next.t > positionMs) break;
    frame = next;
  }
  const x = (joint: SkeletonJoint) => joint[0] * VIEW_WIDTH;
  const y = (joint: SkeletonJoint) => joint[1] * VIEW_HEIGHT;
  return (
    <svg className="cn-skeleton-stage" viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} role="img" aria-label={`${clip.label} 관절 움직임`} data-t={frame?.t}>
      {frame ? (
        <>
          {CONNECTIONS.map(([from, to]) => {
            const a = frame.lm[from];
            const b = frame.lm[to];
            return a && b ? <line key={`${from}-${to}`} x1={x(a)} y1={y(a)} x2={x(b)} y2={y(b)} /> : null;
          })}
          {frame.lm.map((joint, index) => (
            <circle key={index} cx={x(joint)} cy={y(joint)} r={1} />
          ))}
        </>
      ) : null}
    </svg>
  );
}

/**
 * 직전 10초 관절 좌표를 영상처럼 되풀이 재생합니다(명세 03 F-INC-02 3번). 영상이 아니라 선과 점만 그립니다.
 * 재생·일시정지, 다시 보기, 카메라 탭(두 대 이상)이 있습니다. 카메라를 바꿔도 재생 위치는 이어집니다.
 */
export function SkeletonPlayer({ label, clips }: SkeletonPlayerProps) {
  const [cameraId, setCameraId] = useState<string | null>(null);
  const [positionMs, setPositionMs] = useState(0);
  const [isPlaying, setPlaying] = useState(true);
  const clip = clips.find((c) => c.id === cameraId) ?? clips[0];
  const step = clip ? frameMs(clip) : 0;
  const duration = clip ? (clip.frames.at(-1)?.t ?? 0) + step : 0;

  useEffect(() => {
    if (!isPlaying || !step) return;
    const id = setInterval(() => setPositionMs((now) => (now + step >= duration ? 0 : now + step)), step);
    return () => clearInterval(id);
  }, [isPlaying, step, duration]);

  if (!clip) return null;
  const stage = <Stage clip={clip} positionMs={positionMs} />;
  return (
    <section className="cn-media cn-skeleton" aria-label={label}>
      <strong className="text-heading text-fg-strong">{label}</strong>
      {clips.length > 1 ? (
        <Tabs label="카메라" current={clip.id} onSelect={setCameraId} items={clips.map((c) => ({ key: c.id, label: c.label, content: stage }))} />
      ) : (
        stage
      )}
      <div className="flex justify-center gap-3">
        <Button variant="secondary" size="medium" onClick={() => setPlaying(!isPlaying)}>
          {isPlaying ? "일시정지" : "재생"}
        </Button>
        <Button
          variant="secondary"
          size="medium"
          onClick={() => {
            setPositionMs(0);
            setPlaying(true);
          }}
        >
          다시 보기
        </Button>
      </div>
    </section>
  );
}
