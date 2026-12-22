import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "./Button.js";
import { Tabs } from "./Tabs.js";
import { clipBodyUnit, correctFrames, createLiveSmoother, figureOf, limbPath, pathOf, type CorrectedFrame, type LiveSmoother, type Point } from "./skeleton-pose.js";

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

/**
 * 한 프레임의 사람 모양: 옅은 회색 몸(12/16 반영본 "나"의 색) + 그 안의 연한 뼈대 선과 관절 점.
 * 몸 굵기와 보정은 12/17 비교 시안 "다"를 따르고, 진한 윤곽선은 넣지 않습니다(12/17 사용자 결정).
 * 부위별 살(가늘어지는 팔·다리, 몸통, 목, 머리, 손, 발)을 붙인 뒤 약한 흐림 + 경계 세우기 필터로 이음매를 녹여 한 덩어리로 보이게 합니다.
 */
function Stage({ clip, frames, positionMs, bodyUnit = 0 }: { clip: SkeletonPlayerClip; frames: ReadonlyArray<CorrectedFrame>; positionMs: number; bodyUnit?: number }) {
  const filterId = `cn-skeleton-melt-${useId().replace(/:/g, "")}`;
  let frame = frames[0];
  for (const next of frames) {
    if (next.t > positionMs) break;
    frame = next;
  }
  const figure = frame ? figureOf(frame.points, SCALE, bodyUnit) : null;
  return (
    <svg className="cn-skeleton-stage" viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} role="img" aria-label={`${clip.label} 관절 움직임`} data-t={frame?.t}>
      <defs>
        <filter id={filterId} x="-10%" y="-10%" width="120%" height="120%">
          <feGaussianBlur in="SourceGraphic" stdDeviation={0.55} />
          <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 18 -7" />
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
  const bodyUnit = useMemo(() => clipBodyUnit(corrected, SCALE), [corrected]);

  if (!clip) return null;
  const stage = <Stage clip={clip} frames={corrected} positionMs={positionMs} bodyUnit={bodyUnit} />;
  return (
    <section className="cn-media cn-skeleton" aria-label={label}>
      <strong className="text-heading text-fg-strong">{label}</strong>
      {clips.length > 1 ? (
        <Tabs label="카메라" current={clip.id} onSelect={setCameraId} items={clips.map((c) => ({ key: c.id, label: c.label, content: stage }))} />
      ) : (
        stage
      )}
      {/* 재생 조작은 보조 동작이라 회색(12/22 사용자 지적: 연한 초록 버튼이 주 동작과 위계가 안 갈림) */}
      <div className="flex justify-center gap-3">
        <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => setPlaying(!isPlaying)}>
          {isPlaying ? "일시정지" : "재생"}
        </Button>
        <Button
          variant="secondary"
          size="medium"
          className="cn-act-gray"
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

export type LiveSkeletonCamera = {
  /** 카메라 구분 값 */
  id: string;
  /** 카메라 탭 이름 */
  label: string;
  /** 지금 좌표. 사람이 잡히지 않았으면 `null`(빈 화면) */
  lm: ReadonlyArray<SkeletonJoint> | null;
  /** "마지막 수신 3초 전"처럼 화면에 보일 문구(시각 계산은 쓰는 쪽이 합니다) */
  note: string;
  /** 이 좌표를 받은 시각(밀리초). 떨림 보정에 씁니다. 생략하면 새 좌표를 처음 그릴 때의 시각을 씁니다. */
  receivedAtMs?: number;
};
export type LiveSkeletonProps = {
  /** 화면 읽기 이름. 예: "실시간 스켈레톤" */
  label: string;
  cameras: ReadonlyArray<LiveSkeletonCamera>;
  /** 좌표가 아직 오지 않았을 때의 문구 */
  emptyText: string;
};

/**
 * 실시간으로 들어오는 좌표의 지금 모습을 그립니다(명세 03 F-LIVE-02). 재생 부품(`SkeletonPlayer`)과 같은 사람 모양을 쓰되 되풀이 재생 없이 마지막 좌표만 보입니다.
 * 카메라가 두 대 이상이면 탭으로 바꾸고, 카메라마다 마지막 수신 문구를 보입니다. 좌표는 바꾸거나 저장하지 않습니다.
 * 화면에서만 카메라마다 잔떨림을 앞방향으로 다듬고(`createLiveSmoother`), 몸 굵기는 재생처럼 최근 프레임의 중앙값 하나로 고정합니다(#1005).
 * 보이지 않는 탭의 카메라도 받은 좌표로 보정을 이어 가서, 탭을 바꿔도 처음부터 다시 다듬지 않습니다. 사람이 잡히지 않으면(`lm` null) 그 카메라의 보정을 버립니다.
 */
export function LiveSkeleton({ label, cameras, emptyText }: LiveSkeletonProps) {
  const [cameraId, setCameraId] = useState<string | null>(null);
  const smoothers = useRef(new Map<string, { smoother: LiveSmoother; lm: LiveSkeletonCamera["lm"]; frame: CorrectedFrame }>());
  // 같은 좌표(같은 배열)는 다시 넣지 않아, 다시 그리거나 두 번 그려도 보정이 한 번만 진행됩니다.
  for (const c of cameras) {
    const known = smoothers.current.get(c.id);
    if (!c.lm) {
      smoothers.current.delete(c.id);
      continue;
    }
    if (known?.lm === c.lm) continue;
    const smoother = known?.smoother ?? createLiveSmoother();
    smoothers.current.set(c.id, { smoother, lm: c.lm, frame: smoother.push(c.receivedAtMs ?? Date.now(), c.lm) });
  }
  const camera = cameras.find((c) => c.id === cameraId) ?? cameras[0];
  const live = camera ? smoothers.current.get(camera.id) : undefined;
  const frames = live ? [live.frame] : [];
  const bodyUnit = live ? live.smoother.bodyUnit(SCALE) : 0;
  if (!camera) {
    return (
      <section className="cn-media cn-skeleton" aria-label={label}>
        <strong className="text-heading text-fg-strong">{label}</strong>
        <p className="text-fg-subtle">{emptyText}</p>
      </section>
    );
  }
  const stage = (
    <>
      <Stage clip={{ id: camera.id, label: camera.label, fps: 1, frames: [] }} frames={frames} positionMs={live?.frame.t ?? 0} bodyUnit={bodyUnit} />
      <p className="text-center text-fg-subtle">{camera.note}</p>
    </>
  );
  return (
    <section className="cn-media cn-skeleton" aria-label={label}>
      <strong className="text-heading text-fg-strong">{label}</strong>
      {cameras.length > 1 ? (
        <Tabs label="카메라" current={camera.id} onSelect={setCameraId} items={cameras.map((c) => ({ key: c.id, label: c.label, content: stage }))} />
      ) : (
        stage
      )}
    </section>
  );
}
