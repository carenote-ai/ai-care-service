import type { EmergencyBandResponse } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { matchesStoredAckTokenHash, openAckToken } from "@ai-care/shared/notification";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq } from "drizzle-orm";
import { isOpenStatus } from "../incidents/incident-access.js";

// 로그인 전 긴급 띠 (명세 02 F-AUTH-04 6번, 06장 3-3, 이슈 #126). 푸시의 `ackToken`으로 가린 이름과 사건 시각만 답합니다.
// 푸시에 이름을 싣지 않는 규칙(1장 S15)의 예외이고 `보안 확인 전`입니다. 띠를 본 것은 열람이 아니라서 알림 상태·타이머·사건 기록을 바꾸지 않습니다(읽기만 합니다).
// 토큰으로 더 넓게 열지 않습니다: 그 알림이 딸린 사건 하나, 응답은 두 필드뿐입니다.

const { incidents, notifications, recipients } = schema;

const MASK = "○";

/**
 * 이름의 가운데 글자를 가립니다(`[제안]`, 명세에 방식이 없음): 첫 글자와 마지막 글자만 두고 사이를 `○`로 바꿉니다("김○순").
 * 두 글자는 끝 글자를 가립니다("김○"), 한 글자는 모두 가립니다.
 */
export function maskName(name: string): string {
  const chars = [...name.trim()];
  if (chars.length <= 1) {
    return MASK;
  }
  if (chars.length === 2) {
    return `${chars[0]}${MASK}`;
  }
  return `${chars[0]}${MASK.repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

export interface EmergencyBandDeps {
  db: Pick<DbExecutor, "select">;
  ackTokenSecret: string;
}

export function createEmergencyBandService(deps: EmergencyBandDeps) {
  return {
    /**
     * 토큰이 없거나(호출한 쪽이 처리) 맞지 않거나, 그 사건에 딸린 알림의 토큰이 아니면 401 `AUTH_TOKEN_INVALID`입니다.
     * 사건이 끝났으면 409 `INCIDENT_ALREADY_CLOSED`입니다.
     */
    async get(incidentId: string, ackToken: string): Promise<EmergencyBandResponse> {
      const opened = openAckToken(deps.ackTokenSecret, ackToken);
      if (!opened.ok) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      const [note] = await deps.db
        .select({ incidentId: notifications.incidentId, ackTokenHash: notifications.ackTokenHash })
        .from(notifications)
        .where(eq(notifications.id, opened.notificationId))
        .limit(1);
      if (!note || note.incidentId !== incidentId || !matchesStoredAckTokenHash(ackToken, note.ackTokenHash)) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      const [row] = await deps.db
        .select({ status: incidents.status, detectedAt: incidents.detectedAt, name: recipients.name })
        .from(incidents)
        .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
        .where(eq(incidents.id, incidentId))
        .limit(1);
      if (!row) {
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      if (!isOpenStatus(row.status)) {
        throw appErrorOf("INCIDENT_ALREADY_CLOSED");
      }
      return { maskedName: maskName(row.name), detectedAt: row.detectedAt.toISOString() };
    },
  };
}

export type EmergencyBandService = ReturnType<typeof createEmergencyBandService>;
