import type { GuardianRecipientListItem, RecipientListQuery, Role } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor, type FieldCipher } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { loadOpenIncidents } from "./dashboard.repository.js";
import { pickActiveIncident, type OpenIncidentFact } from "./dashboard.rules.js";
import * as repo from "./recipients.repository.js";

// 보호자 범위 `GET /recipients` (보호자 홈 `GD-010`, F-MON-03, 이슈 #146 중간발표 범위).
// 연결 확인은 `guardians`(연결 중인 행)를 읽는 조회 하나로 합니다. 연결을 끊으면(#119) 다음 조회부터 빠집니다.
// 응답 필드는 허용 목록으로 하나씩 고릅니다(점수·감지 근거·기기 상태·주소·생년월일·비상연락망·담당자 전화번호는 읽지도 않습니다).

export interface GuardianListDeps {
  db: NodePgDatabase<typeof schema>;
  cipher: FieldCipher;
}

export interface GuardianActor {
  userId: string;
  role: Role;
}

const CursorPayload = z.object({ code: z.string() });

export function createGuardianRecipientsService(deps: GuardianListDeps) {
  const { db, cipher } = deps;

  /** 연결 확인을 마친 대상자 행을 보호자 허용 목록 항목으로 바꿉니다. 목록과 상세(#120)가 같은 함수를 씁니다. */
  async function itemsOf(guardianUserId: string, page: repo.GuardianRecipientRow[]): Promise<GuardianRecipientListItem[]> {
    const ids = page.map((row) => row.id);

    // 진행 중 사건은 대시보드와 같은 조회·같은 고르기 기준을 씁니다. 공유 알림이 꺼진 대상자는 사건을 읽지도 않습니다.
    const alertIds = page.filter((row) => row.isGuardianAlertEnabled).map((row) => row.id);
    const [openIncidents, delivered] = await Promise.all([
      loadOpenIncidents(db, alertIds),
      repo.loadLastGuardianReportDelivered(db, guardianUserId, ids),
    ]);
    const incidentsBy = new Map<string, OpenIncidentFact[]>();
    for (const row of openIncidents) {
      incidentsBy.set(row.recipientId, [...(incidentsBy.get(row.recipientId) ?? []), row]);
    }

    const items: GuardianRecipientListItem[] = [];
    for (const row of page) {
      const active = pickActiveIncident(incidentsBy.get(row.id) ?? []);
      items.push({
        id: row.id,
        name: row.name,
        phone: row.phoneEnc ? await cipher.decrypt("phone", row.phoneEnc) : null,
        condition: active ? "CHECK_NEEDED" : "NORMAL",
        activeIncident: active ? { id: active.id, type: active.type, detectedAt: active.detectedAt.toISOString() } : null,
        lastReportDeliveredAt: delivered.get(row.id)?.toISOString() ?? null,
        agency: { name: row.agencyName, phone: row.agencyPhone },
      });
    }
    return items;
  }

  return {
    /** `GET /recipients/{recipientId}` (보호자). 연결되지 않았거나 운영 중이 아니면 403입니다(없는 대상자도 같음). */
    async get(actor: GuardianActor, recipientId: string): Promise<GuardianRecipientListItem> {
      if (actor.role !== "GUARDIAN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const rows = await repo.listGuardianRecipients(db, { guardianUserId: actor.userId, recipientId, limit: 1 });
      const [item] = await itemsOf(actor.userId, rows.slice(0, 1));
      if (!item) {
        throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
      }
      return item;
    },

    async list(actor: GuardianActor, query: RecipientListQuery): Promise<{ items: GuardianRecipientListItem[]; nextCursor: string | null }> {
      if (actor.role !== "GUARDIAN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const afterCode = query.cursor ? decodeCursor(query.cursor, CursorPayload).code : undefined;
      const rows = await repo.listGuardianRecipients(db, { guardianUserId: actor.userId, afterCode, limit: query.limit });
      const page = rows.slice(0, query.limit);
      const items = await itemsOf(actor.userId, page);
      const last = page.at(-1);
      return { items, nextCursor: rows.length > query.limit && last ? encodeCursor({ code: last.recipientCode }) : null };
    },
  };
}
