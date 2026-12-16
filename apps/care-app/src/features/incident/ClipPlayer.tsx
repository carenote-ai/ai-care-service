import { useMemo } from "react";
import { hasClipZ, type IncidentClip } from "@ai-care/contracts";
import { Button, ListState, MediaSlot, SkeletonPlayer, type SkeletonPlayerClip } from "@ai-care/ui";
import type { IncidentClipsQuery } from "./queries.js";

// 클립은 넘어진 때 앞 5초 + 뒤 5초입니다(명세 03 F-DET-03 2번, #785).
const LABEL = "낙상 전후 10초";

/** 재생에 쓰는 `[x, y, 신뢰도]`만 남깁니다. 버전 2 클립은 세 번째 값이 z이고 네 번째가 신뢰도입니다(명세 6장 3-1). */
export function toPlayerClip(clip: IncidentClip): SkeletonPlayerClip {
  const confidenceAt = hasClipZ(clip.schemaVersion) ? 3 : 2;
  return {
    id: clip.deviceId,
    label: clip.label,
    fps: clip.fps,
    frames: clip.frames.map((frame) => ({ t: frame.t, lm: frame.lm.map((joint) => [joint[0], joint[1], joint[confidenceAt] ?? 0] as const) })),
  };
}

/** `ST-020`·`ST-031`의 낙상 전후 10초 재생 자리(명세 03 F-INC-02 3번). 감지한 카메라를 먼저 보입니다. */
export function ClipPlayer({ query }: { query: IncidentClipsQuery }) {
  const data = query.data;
  const clips = useMemo(() => [...(data?.clips ?? [])].sort((a, b) => Number(b.isDetected) - Number(a.isDetected)).map(toPlayerClip), [data]);
  if (data && !data.isExpired && clips.length > 0) {
    return <SkeletonPlayer label={LABEL} clips={clips} />;
  }
  return (
    <MediaSlot label={LABEL}>
      <strong className="text-heading text-fg-strong">{LABEL}</strong>
      {data ? (
        <span>{data.isExpired ? "보존 기간이 지났습니다" : "재생할 움직임 기록이 없습니다"}</span>
      ) : query.isError ? (
        <>
          <span role="alert">움직임 기록을 불러오지 못했습니다</span>
          <Button variant="secondary" size="medium" onClick={() => void query.refetch()}>
            다시 시도
          </Button>
        </>
      ) : (
        <ListState state="loading" />
      )}
    </MediaSlot>
  );
}
