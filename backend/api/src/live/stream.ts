import type { DeviceStreamInstruction } from "@ai-care/contracts";
import type { DetectionConfig } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { liveRoomNameOf, signLiveKitToken, type LiveKitConfig } from "@ai-care/shared/realtime";
import { isOpenStatus } from "../incidents/incident-access.js";
import * as repo from "./live.repository.js";

// 감지 앱의 영상 송출 지시 (명세 03 F-LIVE-03 1·3번, 06장 2-3 "송출 지시"·06장 5 `STREAM_START`, 이슈 #185).
// 사건이 생길 때의 `STREAM_START`, 기기가 다시 붙을 때의 현재 상태, `GET /devices/{deviceId}/state`의 `stream`이 모두 이 함수 하나를 씁니다.
//
// 지시를 내는 때: 영상 기능이 켜져 있고(LiveKit 설정), 대상자가 영상 열람에 동의했고, 사건이 진행 중이고, 열람 시간이 끝나지 않았을 때.
//   열람 시간은 #182와 같습니다. 방 행이 있으면 그 만료 시각(연장 포함)과 닫힘, 없으면 1차 알림 시각 + `incident.live_link_ttl_min`분.
//   1차 알림 전이면 열람 시간이 아직 시작하지 않았으므로 지시를 냅니다(사건이 생기면 바로 송출, F-LIVE-03 1번).
//   방 행이 영상 없이(`is_video_enabled` 거짓) 만들어졌으면 시청 토큰을 주지 않으므로 송출도 하지 않습니다.
// 송출 토큰: 그 방에 송출만(`canPublish`), 시청·데이터 송신 불가. 참가자 이름은 기기마다 달라야 해(같은 이름이면 LiveKit이 앞 연결을 끊음) `publisher:<기기 ID>`입니다.
//   유효시간은 남은 열람 시간이고, 1차 알림 전이면 `live_link_ttl_min`분입니다. 연장으로 열람 시간이 늘면 기기는 다음 상태 조회에서 새 토큰을 받습니다.
//   토큰 만료만으로는 이미 붙은 송출이 끊기지 않으므로 끝낼 때는 방 닫기(`LIVE_ROOM_CLOSE`)·`STREAM_STOP`·상태 조회의 `stream: null`이 끊습니다.
// 토큰·방 이름은 로그에 남기지 않습니다.

const MIN_MS = 60_000;

/** LiveKit 참가자 이름 앞부분. webhook의 시청자(`viewer:`) 감사 로그와 섞이지 않습니다. */
export const PUBLISHER_PREFIX = "publisher:";

export interface LiveStreamDeps {
  db: DbExecutor;
  config: Pick<DetectionConfig, "incident">;
  /** LiveKit 설정. 없으면 영상 기능이 꺼진 것으로 보고 늘 지시가 없습니다. */
  liveKit: LiveKitConfig | null;
  /** 시험용 시계(초). 토큰 시각에만 씁니다. 열람 시간은 DB 시각으로 봅니다. */
  nowSec?: () => number;
}

export interface LiveStream {
  /** 이 사건에서 이 감지 기기가 지금 송출해야 하면 송출 지시, 아니면 null */
  instructionFor(input: { incidentId: string; deviceId: string }): Promise<DeviceStreamInstruction | null>;
}

export function createLiveStream(deps: LiveStreamDeps): LiveStream {
  const { db, config, liveKit } = deps;
  const ttlMs = config.incident.live_link_ttl_min * MIN_MS;
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));

  return {
    async instructionFor({ incidentId, deviceId }) {
      if (!liveKit) return null;
      const incident = await repo.findLiveIncident(db, incidentId);
      if (!incident || !isOpenStatus(incident.status) || incident.liveVideoConsentedAt === null) return null;
      const [room, now] = await Promise.all([repo.findRoomByIncident(db, incidentId), repo.dbNow(db)]);

      let expiresAt: Date;
      if (room) {
        if (room.closedAt !== null || !room.isVideoEnabled) return null;
        expiresAt = room.expiresAt;
      } else if (incident.step1NotifiedAt !== null) {
        expiresAt = new Date(incident.step1NotifiedAt.getTime() + ttlMs);
      } else {
        expiresAt = new Date(now.getTime() + ttlMs);
      }
      const ttlSec = Math.floor((expiresAt.getTime() - now.getTime()) / 1000);
      if (ttlSec < 1) return null;

      const roomName = room?.roomName ?? liveRoomNameOf(incidentId);
      const token = signLiveKitToken(liveKit, {
        identity: `${PUBLISHER_PREFIX}${deviceId}`,
        ttlSec,
        // 송출 토큰: 송출만. 시청·데이터 송신은 막습니다(F-LIVE-03 3번, 인프라 3.20.4).
        grant: { room: roomName, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false },
        nowSec: nowSec(),
      });
      return { roomName, url: liveKit.publicUrl, token };
    },
  };
}
