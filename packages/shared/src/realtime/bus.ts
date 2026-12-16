import { IncidentUpdatedPayload } from "@ai-care/contracts";
import { z } from "zod";

// 서버 여러 대 사이의 전달(Redis pub/sub). 보내는 서버도 이 채널로 받아서 자기 연결에 전합니다(한 가지 경로).
// 이 메시지는 서버끼리만 주고받습니다. 화면·기기로 나가는 것은 `payload`(contracts의 WebSocket 메시지)뿐입니다.

export const REALTIME_CHANNEL = "realtime:bus";

/** 서버 → 감지 기기 지시 중 서버 사이 전달 채널로 보내는 것. `STREAM_STOP`은 사건 종료 후처리(#134)가 보냅니다. */
export const DeviceCommandType = z.enum(["INCIDENT_MODE_START", "INCIDENT_MODE_STOP", "RECHECK_REQUEST", "STREAM_STOP"]);
export type DeviceCommandType = z.infer<typeof DeviceCommandType>;

export const RealtimeBusMessage = z.discriminatedUnion("kind", [
  /** 사건이 새로 생겼거나 상태가 바뀜. 받은 서버가 연결마다 그 사건을 볼 권한을 확인해 보냅니다. */
  z.object({
    kind: z.literal("INCIDENT_UPDATED"),
    recipientId: z.uuid(),
    payload: IncidentUpdatedPayload,
    traceId: z.string(),
  }),
  /** 감지 기기에 보내는 지시. 그 기기가 붙어 있는 서버만 전합니다. */
  z.object({
    kind: z.literal("DEVICE_COMMAND"),
    deviceIds: z.array(z.uuid()),
    type: DeviceCommandType,
    payload: z.record(z.string(), z.unknown()),
    traceId: z.string(),
  }),
  /** 감지 기기의 열린 연결을 닫음(토큰 폐기, #94). 그 기기가 붙어 있는 서버만 닫습니다. `reason`은 닫힘 사유로 기기에 전합니다. */
  z.object({
    kind: z.literal("DEVICE_DISCONNECT"),
    deviceIds: z.array(z.uuid()),
    reason: z.literal("DEVICE_TOKEN_REVOKED"),
    traceId: z.string(),
  }),
]);
export type RealtimeBusMessage = z.infer<typeof RealtimeBusMessage>;

export function parseBusMessage(raw: string): RealtimeBusMessage | null {
  try {
    const parsed = RealtimeBusMessage.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
