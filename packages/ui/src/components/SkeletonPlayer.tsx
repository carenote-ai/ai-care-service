import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "./Button.js";
import { Tabs } from "./Tabs.js";
import { correctFrames, figureOf, limbPath, pathOf, type CorrectedFrame, type Point } from "./skeleton-pose.js";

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

// 좌표에 화면 비율이 없어 세로로 세운 4:3 카메라(3:4)로 그립니다.
const VIEW_WIDTH = 75;
const VIEW_HEIGHT = 100;
const SCALE: Point = [VIEW_WIDTH, VIEW_HEIGHT];

const frameMs = (clip: SkeletonPlayerClip) => 1000 / clip.fps;

/** 윤곽선 두께(그림 좌표). 한 덩어리 몸 모양을 이만큼 안으로 깎아 남은 테두리를 진하게 칠합니다. */
const OUTLINE_WIDTH = 0.55;

/**
 * 한 프레임의 사람 모양: 날렵한 진한 윤곽 + 아주 옅은 속 채움 + 그 안의 연한 뼈대 선과 관절 점(12/17 비교 시안 "다").
 * 부위별 살(가늘어지는 팔·다리, 몸통, 목, 머리, 손, 발)을 붙인 뒤 필터로 한 덩어리로 녹이고, 바깥 테두리만 진하게 그립니다.
 */
function Stage({ clip, frames, positionMs }: { clip: SkeletonPlayerClip; frames: ReadonlyArray<CorrectedFrame>; positionMs: number }) {
  const filterId = `cn-skeleton-outline-${useId().replace(/:/g, "")}`;
  let frame = frames[0];
  for (const next of frames) {
    if (next.t > positionMs) break;
    frame = next;
  }
  const figure = frame ? figureOf(frame.points, SCALE) : null;
  return (
    <svg className="cn-skeleton-stage" viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} role="img" aria-label={`${clip.label} 관절 움직임`} data-t={frame?.t}>
      <defs>
        <filter id={filterId} x="-15%" y="-15%" width="130%" height="130%">
          <feGaussianBlur in="SourceAlpha" stdDeviation={0.55} result="blur" />
          <feColorMatrix in="blur" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 18 -7" result="shape" />
          <feMorphology in="shape" operator="erode" radius={OUTLINE_WIDTH} result="inner" />
          <feComposite in="shape" in2="inner" operator="out" result="ring" />
          <feFlood className="cn-skeleton-ink" result="ink" />
          <feComposite in="ink" in2="ring" operator="in" result="ringInk" />
          <feFlood className="cn-skeleton-fill" result="paper" />
          <feComposite in="paper" in2="inner" operator="in" result="innerFill" />
          <feMerge>
            <feMergeNode in="innerFill" />
            <feMergeNode in="ringInk" />
          </feMerge>
        </filter>
      </defs>
      {figure ? (
        <>
          <g className="cn-skeleton-body" filter={`url(#${filterId})`}>
            {figure.head ? <ellipse cx={figure.head.center[0]} cy={figure.head.center[1]} rx={figure.head.r} ry={figure.head.r * 0.9} /> : null}
            {figure.torso ? <path d={pathOf(figure.torso)} /> : null}
            {figure.limbs.map((limb, i) => (
              <g key={i}>
                <path d={limbPath(limb)} />
                <circle cx={limb.a[0]} cy={limb.a[1]} r={limb.ra} />
                <circle cx={limb.b[0]} cy={limb.b[1]} r={limb.rb} />
              </g>
            ))}
          </g>
          <g className="cn-skeleton-bones">
            {figure.bones.map((line, i) => (
              <path key={i} d={pathOf(line, false)} />
            ))}
            {figure.joints.map(([cx, cy], i) => (
              <circle key={`j${i}`} cx={cx} cy={cy} r={0.65} />
            ))}
          </g>
        </>
      ) : null}
    </svg>
  );
}

/**
 * 직전 10초 관절 좌표를 영상처럼 되풀이 재생합니다(명세 03 F-INC-02 3번). 영상이 아니라 좌표로 그린 사람 모양입니다.
 * 좌표는 화면에서만 튀는 점과 발 떨림을 고치고 신뢰도 낮은 점을 빼서 그립니다(`skeleton-pose.ts`). 받은 좌표 자체는 바꾸지 않습니다.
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

  const corrected = useMemo(() => (clip ? correctFrames(clip.frames) : []), [clip]);

  if (!clip) return null;
  const stage = <Stage clip={clip} frames={corrected} positionMs={positionMs} />;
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
