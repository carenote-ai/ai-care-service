import type { LiveVideoToken } from "@ai-care/contracts";
import { LiveVideo } from "@ai-care/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LIVE_VIDEO_FALLBACK_SEC } from "../../config/env.js";
import type { VideoLink } from "./skeletonView.js";
import { connectLiveKitRoom, type ConnectVideoRoom, type VideoCamera } from "./videoRoom.js";

/** 영상 위 안내(F-LIVE-03 6번, 문구는 `[제안]`) */
export const LIVE_VIDEO_NOTICE = "저장되지 않는 실시간 영상";
const LIVE_VIDEO_EMPTY_TEXT = "영상을 기다리는 중입니다";

/**
 * 실시간 영상 보기(명세 03 F-LIVE-03 4번, F-LIVE-04, 이슈 #185). 열람 토큰의 `video`가 있을 때만 방에 붙습니다.
 * `video`가 null(영상 미동의·영상 기능 꺼짐)이면 아무것도 돌려주지 않아 영상 영역 자체가 없고 스켈레톤만 보입니다.
 * - 연결 상태를 `VideoLink`로 돌려주면 `LiveSkeletonView`가 끊김 `live.video_fallback_sec`초 뒤 스켈레톤으로 바꿉니다. 처음 연결도 시작한 때부터 잽니다.
 * - 방은 방 주소·이름이 바뀔 때만 새로 붙습니다. 같은 방의 새 토큰(티켓 갱신·남은 시간 확인으로 다시 받은 것)은 다음 재접속에만 씁니다.
 * - 연결이 완전히 끊기면 `live.video_fallback_sec`초마다 다시 붙어 봅니다. 열람이 끝나면 이 화면이 사라져 연결도 닫힙니다.
 * - 카메라 전환은 감지 폰(송출 참가자) 사이를 고르는 것입니다. 이름은 사건 상세의 카메라 이름, 모르면 "카메라 n"입니다.
 */
export function useLiveVideo(
  access: LiveVideoToken | null,
  cameraNames?: ReadonlyMap<string, string>,
  connect: ConnectVideoRoom = connectLiveKitRoom,
): { link: VideoLink; node: ReactNode } | undefined {
  const roomKey = access ? `${access.url}\n${access.roomName}` : null;
  const tokenRef = useRef(access);
  tokenRef.current = access ?? tokenRef.current;

  const [cameras, setCameras] = useState<VideoCamera[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [link, setLink] = useState<VideoLink>({ status: "DISCONNECTED", sinceMs: Date.now() });
  const [attempt, setAttempt] = useState(0);
  const [element, setElement] = useState<HTMLVideoElement | null>(null);

  useEffect(() => {
    const latest = tokenRef.current;
    if (!roomKey || !latest) return;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let hasCameras = false;
    const markDisconnected = () => setLink((prev) => (prev.status === "DISCONNECTED" ? prev : { status: "DISCONNECTED", sinceMs: Date.now() }));
    const connection = connect(
      { url: latest.url, token: latest.token },
      {
        onCameras(next) {
          hasCameras = next.length > 0;
          setCameras(next);
          if (hasCameras) setLink({ status: "CONNECTED" });
          else markDisconnected();
        },
        onDisconnected(isFinal) {
          markDisconnected();
          if (isFinal && retry === null) retry = setTimeout(() => setAttempt((n) => n + 1), LIVE_VIDEO_FALLBACK_SEC * 1000);
        },
        onReconnected() {
          if (hasCameras) setLink({ status: "CONNECTED" });
        },
      },
    );
    return () => {
      if (retry !== null) clearTimeout(retry);
      connection.close();
      setCameras([]);
    };
  }, [roomKey, attempt, connect]);

  const selected = cameras.find((c) => c.deviceId === current) ?? cameras[0];
  useEffect(() => {
    if (!element || !selected) return;
    selected.attach(element);
    return () => selected.detach(element);
  }, [element, selected]);

  if (!access) return undefined;
  return {
    link,
    node: (
      <LiveVideo
        label="실시간 영상"
        notice={LIVE_VIDEO_NOTICE}
        emptyText={LIVE_VIDEO_EMPTY_TEXT}
        cameras={cameras.map((c, index) => ({ id: c.deviceId, label: cameraNames?.get(c.deviceId) ?? `카메라 ${index + 1}` }))}
        current={selected?.deviceId ?? null}
        onSelect={setCurrent}
        videoRef={setElement}
      />
    ),
  };
}
