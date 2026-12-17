// 실시간 스켈레톤 보기의 값 계산(명세 03 F-LIVE-02·F-LIVE-04, 이슈 #184). 화면 부품은 이 값을 그대로 그립니다.
import type { LiveFrame } from "../../realtime/index.js";

/** 카메라(감지 폰) 하나의 마지막 좌표. 화면에만 두고 저장하지 않습니다. */
export interface LiveCamera {
  deviceId: string;
  /** 처음 좌표를 받은 순서(1부터). 카메라 이름을 모를 때 "카메라 n"에 씁니다. */
  order: number;
  lm: LiveFrame["lm"];
  posture: LiveFrame["posture"];
  /** 앱이 마지막 좌표를 받은 시각(밀리초). 기기 시각을 믿지 않으려 앱이 받은 때를 씁니다. */
  receivedAtMs: number;
}

/** 카메라 탭 이름. 사건 상세가 이름을 주면 그것을, 모르면 받은 순서로 "카메라 n"을 씁니다. */
export function cameraLabel(camera: Pick<LiveCamera, "deviceId" | "order">, names: ReadonlyMap<string, string> | undefined): string {
  return names?.get(camera.deviceId) ?? `카메라 ${camera.order}`;
}

/** "마지막 수신 n초 전"(F-LIVE-02 2번). 시계가 어긋나 음수가 되면 0초로 봅니다. */
export function lastReceivedText(receivedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - receivedAtMs) / 1000));
  return `마지막 수신 ${sec}초 전`;
}

/** 새 좌표를 받은 카메라 목록으로 합칩니다. 받은 순서는 처음 받은 때로 정하고 바뀌지 않습니다. */
export function applyFrame(cameras: readonly LiveCamera[], frame: LiveFrame, receivedAtMs: number): LiveCamera[] {
  const known = cameras.find((c) => c.deviceId === frame.deviceId);
  const next: LiveCamera = { deviceId: frame.deviceId, order: known?.order ?? cameras.length + 1, lm: frame.lm, posture: frame.posture, receivedAtMs };
  return known ? cameras.map((c) => (c.deviceId === frame.deviceId ? next : c)) : [...cameras, next];
}

/** 영상 연결 상태. 영상은 #185(LiveKit)가 붙입니다. 영상이 없으면(`NONE`: 미동의·기능 꺼짐) 처음부터 스켈레톤만 보입니다. */
export type VideoLink = { status: "NONE" } | { status: "CONNECTED" } | { status: "DISCONNECTED"; sinceMs: number };

export type LiveMode =
  /** 영상 영역이 없음. 스켈레톤만 보입니다. */
  | "SKELETON_ONLY"
  /** 영상을 보임(연결 중이거나 끊긴 지 `fallbackSec`이 안 됨) */
  | "VIDEO"
  /** 영상이 끊겨 스켈레톤으로 바뀜. "영상 연결이 끊겨 스켈레톤으로 표시 중"을 보입니다. */
  | "FALLBACK";

export const VIDEO_FALLBACK_TEXT = "영상 연결이 끊겨 스켈레톤으로 표시 중";

/**
 * 영상 연결에 실패하거나 `fallbackSec`초 이상 끊기면 스켈레톤으로 바꾸고, 영상이 돌아오면(`CONNECTED`) 다시 영상으로 바꿉니다(F-LIVE-04).
 * 끊긴 시각은 앱이 영상 연결이 끊긴 것을 안 때입니다. 처음부터 연결하지 못한 경우도 연결을 시작한 때부터 잽니다.
 */
export function liveMode(video: VideoLink, nowMs: number, fallbackSec: number): LiveMode {
  if (video.status === "NONE") return "SKELETON_ONLY";
  if (video.status === "CONNECTED") return "VIDEO";
  return nowMs - video.sinceMs >= fallbackSec * 1000 ? "FALLBACK" : "VIDEO";
}
