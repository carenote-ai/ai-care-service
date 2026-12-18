// LiveKit 웹 SDK로 실시간 영상 방에 붙습니다(명세 03 F-LIVE-03 4번, 이슈 #185).
// 화면 코드는 이 파일의 `ConnectVideoRoom`만 보고, 시험은 가짜 구현을 넘깁니다. 토큰·방 이름은 로그에 남기지 않습니다.
// - 시청 토큰은 구독만 됩니다(서버 #182). 이 앱은 카메라·마이크를 열지 않고 아무것도 보내지 않습니다.
// - 감지 폰 하나가 참가자 하나(`publisher:<기기 ID>`)이고, 그 영상 트랙 하나가 카메라 하나입니다.
// - 영상은 화면에 붙였다 떼기만 하고 저장하지 않습니다.
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from "livekit-client";

/** 영상을 받은 카메라 하나 */
export interface VideoCamera {
  /** 감지 기기 번호. 사건 상세의 카메라 이름과 스켈레톤 카메라 번호와 같습니다. */
  deviceId: string;
  attach(element: HTMLVideoElement): void;
  detach(element: HTMLVideoElement): void;
}

export interface VideoRoomHandlers {
  /** 지금 영상을 받는 카메라 목록(붙은 순서) */
  onCameras(cameras: VideoCamera[]): void;
  /** 방과의 연결이 끊김. `isFinal`이 거짓이면 SDK가 다시 붙는 중이고 붙으면 `onReconnected`, 참이면 연결이 끝났거나 처음부터 붙지 못함 */
  onDisconnected(isFinal: boolean): void;
  onReconnected(): void;
}

export interface VideoRoomConnection {
  close(): void;
}

export type ConnectVideoRoom = (access: { url: string; token: string }, handlers: VideoRoomHandlers) => VideoRoomConnection;

const PUBLISHER_PREFIX = "publisher:";

/** 참가자 이름에서 감지 기기 번호. 송출 토큰이 아닌 참가자(시청자)면 null */
export function deviceIdOfIdentity(identity: string): string | null {
  return identity.startsWith(PUBLISHER_PREFIX) ? identity.slice(PUBLISHER_PREFIX.length) || null : null;
}

export const connectLiveKitRoom: ConnectVideoRoom = (access, handlers) => {
  const room = new Room({ adaptiveStream: true, dynacast: false });
  const tracks = new Map<string, RemoteTrack>();
  let closed = false;

  const emit = () => {
    if (closed) return;
    handlers.onCameras(
      [...tracks.entries()].map(([deviceId, track]) => ({
        deviceId,
        attach: (element) => void track.attach(element),
        detach: (element) => void track.detach(element),
      })),
    );
  };
  const remove = (participant: RemoteParticipant) => {
    const deviceId = deviceIdOfIdentity(participant.identity);
    if (deviceId && tracks.delete(deviceId)) emit();
  };

  room
    .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
      const deviceId = deviceIdOfIdentity(participant.identity);
      if (!deviceId || track.kind !== Track.Kind.Video) return;
      tracks.set(deviceId, track);
      emit();
    })
    .on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) => {
      if (track.kind === Track.Kind.Video) remove(participant);
    })
    .on(RoomEvent.ParticipantDisconnected, remove)
    .on(RoomEvent.Reconnecting, () => {
      if (!closed) handlers.onDisconnected(false);
    })
    .on(RoomEvent.Reconnected, () => {
      if (!closed) handlers.onReconnected();
    })
    .on(RoomEvent.Disconnected, () => {
      tracks.clear();
      emit();
      if (!closed) handlers.onDisconnected(true);
    });

  room.connect(access.url, access.token, { autoSubscribe: true }).catch(() => {
    // 연결 실패(미디어 서버 다운, 토큰 만료 등). 화면은 끊김으로 보고 스켈레톤으로 바꿉니다(F-LIVE-04).
    if (!closed) handlers.onDisconnected(true);
  });

  return {
    close() {
      closed = true;
      void room.disconnect();
    },
  };
};
