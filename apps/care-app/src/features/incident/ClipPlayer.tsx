import { Button, ListState, MediaSlot, SkeletonPlayer } from "@ai-care/ui";
import type { IncidentClipsQuery } from "./queries.js";

// 클립은 넘어진 때 앞 5초 + 뒤 5초입니다(명세 03 F-DET-03 2번, #785).
const LABEL = "낙상 전후 10초";

/** `ST-020`·`ST-031`의 낙상 전후 10초 재생 자리(명세 03 F-INC-02 3번). 감지한 카메라를 먼저 보입니다. */
export function ClipPlayer({ query }: { query: IncidentClipsQuery }) {
  const data = query.data;
  if (data && !data.isExpired && data.clips.length > 0) {
    const clips = [...data.clips].sort((a, b) => Number(b.isDetected) - Number(a.isDetected));
    return <SkeletonPlayer label={LABEL} clips={clips.map((clip) => ({ id: clip.deviceId, label: clip.label, fps: clip.fps, frames: clip.frames }))} />;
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
