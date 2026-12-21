import type { LiveVideoToken } from "@ai-care/contracts";
import { Alert, LiveSkeleton } from "@ai-care/ui";
import type { ReactNode } from "react";
import { LIVE_VIDEO_FALLBACK_SEC } from "../../config/env.js";
import { VIDEO_FALLBACK_TEXT, cameraLabel, lastReceivedText, liveMode, type VideoLink } from "./skeletonView.js";
import { useLiveSkeleton } from "./useLiveSkeleton.js";
import { useLiveVideo } from "./useLiveVideo.js";
import type { ConnectVideoRoom } from "./videoRoom.js";

export interface LiveSkeletonViewProps {
  incidentId: string;
  /** 구독에 쓸 1회용 티켓. 없으면 구독하지 않습니다. */
  wsTicket: string | null;
  /** 연결이 끊겼다 다시 인증된 뒤 새 티켓을 받아 달라는 요청 */
  renewTicket: () => void;
  nowMs: number;
  /** 카메라 이름(기기 번호 → 이름). 모르면 "카메라 n" */
  cameraNames?: ReadonlyMap<string, string>;
  /** 영상 접속 정보(열람 토큰의 `video`, #185). null이거나 없으면 영상 영역이 없고 스켈레톤만 보입니다. */
  videoAccess?: LiveVideoToken | null;
  /** 시험용: 영상 방 연결. 생략하면 LiveKit 웹 SDK */
  connectVideo?: ConnectVideoRoom;
  /** 시험용: 영상 영역을 직접 넘깁니다. 있으면 `videoAccess`보다 먼저입니다. */
  video?: { link: VideoLink; node: ReactNode };
}

/**
 * 실시간 스켈레톤 보기(명세 03 F-LIVE-02)와 영상 끊김 시 전환(F-LIVE-04, 이슈 #184). 담당자 `ST-020`의 "실시간"과 보호자 `GD-020`의 "실시간 보기"가 같이 씁니다.
 * 영상이 있으면 영상을 보이다가, 연결에 실패하거나 `live.video_fallback_sec`초 이상 끊기면 스켈레톤으로 바꾸고 안내 문구를 보입니다. 영상이 돌아오면 다시 영상입니다.
 * 스켈레톤 구독은 영상과 상관없이 유지해 바로 바꿀 수 있습니다. 미디어 서버 상태는 체인과 조치에 영향을 주지 않습니다(이 화면에서만 씁니다).
 */
export function LiveSkeletonView({ incidentId, wsTicket, renewTicket, nowMs, cameraNames, videoAccess, connectVideo, video: videoProp }: LiveSkeletonViewProps) {
  const { cameras } = useLiveSkeleton(incidentId, wsTicket, renewTicket);
  const videoFromAccess = useLiveVideo(videoAccess ?? null, cameraNames, connectVideo);
  const video = videoProp ?? videoFromAccess;
  const mode = liveMode(video?.link ?? { status: "NONE" }, nowMs, LIVE_VIDEO_FALLBACK_SEC);
  const skeleton = (
    <LiveSkeleton
      label="실시간 스켈레톤"
      emptyText="좌표를 기다리는 중입니다"
      cameras={cameras.map((c) => ({ id: c.deviceId, label: cameraLabel(c, cameraNames), lm: c.lm, note: lastReceivedText(c.receivedAtMs, nowMs), receivedAtMs: c.receivedAtMs }))}
    />
  );
  return (
    <>
      {mode === "FALLBACK" ? <Alert tone="warning">{VIDEO_FALLBACK_TEXT}</Alert> : null}
      {mode === "VIDEO" ? video?.node : null}
      {/* 영상이 보이는 동안에도 구독은 이어 가고, 영상 쪽 상태가 바뀌면 바로 보이도록 숨기지 않고 그립니다. */}
      <div hidden={mode === "VIDEO"}>{skeleton}</div>
    </>
  );
}
