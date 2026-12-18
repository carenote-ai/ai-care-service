import { EmergencyCallReport, type EmergencyCallDetail, type EmergencyCallListItem, type EmergencyCallListQuery, type EmergencyCallResult } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, notFound, type AuditLog, type FieldCipher, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as repo from "./emergency-calls.repository.js";
import { requireAdminAgencyId } from "./incidents.repository.js";

// 모의 119 접수 내역 `GET /emergency-calls`, 신고 내용 `GET /emergency-calls/{emergencyCallId}` (명세 03 F-ESC-07, 02 F-ADM-02, `AD-061`, 이슈 #137).
// 관리자만 부릅니다. 라우터의 역할 확인과 별도로 여기서 한 번 더 확인합니다(규약 5-5).
// - 목록에는 신고 내용(주소 등)을 싣지 않습니다. 대상자 성명만 사건 목록과 같이 가리지 않고 싣습니다(F-ADM-02).
// - 신고 내용은 한 건 조회에서만 풀고, 풀어서 내줄 때마다 상세 주소 조회로 감사 로그를 남깁니다(01장 3, S13).
//   긴급 대응이 아니므로 비상 기록 예외를 쓰지 않습니다. 감사 로그를 저장하지 못하면 내주지 않습니다.
// - 접수 기록은 읽기만 합니다. 로그와 감사 로그 `detail`에 이름·주소를 넣지 않습니다.

export interface EmergencyCallsDeps {
  db: NodePgDatabase<typeof schema>;
  /** 신고 내용(`purpose=emergency_call`) 복호화 */
  cipher: Pick<FieldCipher, "decrypt">;
  logger: Logger;
  /** 신고 내용 조회의 감사 로그. 생략하면 DB에 저장하는 기본 구현입니다. */
  auditLog?: AuditLog;
}

export interface EmergencyCallActor {
  userId: string;
  role: string;
}

const CursorPayload = z.object({ t: z.iso.datetime({ offset: true }), id: z.uuid() });

/** `emergency_calls.result`의 `FAILED:사유`에서 사유 코드만 꺼냅니다. 코드 모양이 아니면 내보내지 않습니다. */
function failReasonOf(result: string | null): string | null {
  if (result === null || !result.startsWith("FAILED")) return null;
  const reason = result.slice("FAILED:".length);
  return /^[A-Z0-9_]{1,40}$/.test(reason) ? reason : "UNKNOWN";
}

export function resultOf(row: { result: string | null; acceptedAt: Date | null }): EmergencyCallResult {
  if (row.acceptedAt !== null) return "ACCEPTED";
  return row.result !== null && row.result.startsWith("FAILED") ? "FAILED" : "PENDING";
}

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

/** 응답 한 줄. 넣는 칸을 하나씩 고릅니다(허용 목록). */
function itemOf(row: repo.EmergencyCallRow): EmergencyCallListItem {
  const result = resultOf(row);
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    incident: { id: row.incidentId, displayNo: row.displayNo, type: row.incidentType, status: row.incidentStatus, isTest: row.isTest, detectedAt: row.detectedAt.toISOString() },
    recipient: { id: row.recipientId, name: row.recipientName },
    trigger: row.trigger,
    result,
    failReason: result === "FAILED" ? failReasonOf(row.result) : null,
    sentAt: iso(row.sentAt),
    acceptedAt: iso(row.acceptedAt),
    acceptNo: row.acceptNo,
    retryCount: row.retryCount,
    recoveryNotifiedAt: iso(row.recoveryNotifiedAt),
  };
}

export function createEmergencyCallsService(deps: EmergencyCallsDeps) {
  const { db, cipher, logger } = deps;
  const viewAudit = deps.auditLog ?? createAuditLog({ store: createAuditStore(db) });

  function assertAdmin(actor: EmergencyCallActor): void {
    if (actor.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  }

  return {
    async list(actor: EmergencyCallActor, query: EmergencyCallListQuery): Promise<{ items: EmergencyCallListItem[]; nextCursor: string | null }> {
      assertAdmin(actor);
      const after = query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined;
      const rows = await repo.listEmergencyCallRows(db, {
        agencyId: await requireAdminAgencyId(db, actor.userId),
        incidentId: query.incidentId,
        after,
        limit: query.limit,
      });
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(itemOf), nextCursor: rows.length > query.limit && last ? encodeCursor({ t: last.createdAtKey, id: last.id }) : null };
    },

    /** 신고 내용까지. 다른 기관의 접수 기록은 없는 기록과 같이 404입니다. */
    async detail(actor: EmergencyCallActor, emergencyCallId: string, traceId: string): Promise<EmergencyCallDetail> {
      assertAdmin(actor);
      const row = await repo.findEmergencyCallRow(db, emergencyCallId);
      if (!row) throw notFound();
      const agencyId = await requireAdminAgencyId(db, actor.userId);
      if (agencyId !== null && agencyId !== row.agencyId) throw notFound();

      let report: EmergencyCallReport | null = null;
      try {
        // 암호화가 실패해 신고 내용 없이 접수한 줄은 payload_enc가 비어 있어 "신고 내용을 볼 수 없음"으로 보입니다(#306).
        if (row.payloadEnc === null) throw new Error("PAYLOAD_MISSING");
        const parsed = EmergencyCallReport.safeParse(JSON.parse(await cipher.decrypt("emergency_call", row.payloadEnc)));
        if (parsed.success) {
          const { name, address, age, gender, detectedAt, situation } = parsed.data;
          report = { name, address: { region: address.region, detail: address.detail }, age, gender, detectedAt, situation };
        }
      } catch {
        // 아래에서 한 번만 남깁니다.
      }
      if (report === null) {
        logger.warn("모의 119 신고 내용을 풀지 못함", { traceId, incidentId: row.incidentId, emergencyCallId: row.id });
        return { ...itemOf(row), report: null, isReportUnavailable: true };
      }

      // 내주기 전에 감사 로그를 남깁니다. 저장하지 못하면 던져서 신고 내용을 내주지 않습니다.
      await viewAudit.record({
        action: "INCIDENT_ADDRESS_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: row.incidentId,
        result: "SUCCESS",
        detail: { scope: "EMERGENCY_CALL_REPORT", emergencyCallId: row.id },
        traceId,
      });
      return { ...itemOf(row), report, isReportUnavailable: false };
    },
  };
}
