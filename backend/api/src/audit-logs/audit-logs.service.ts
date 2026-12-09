import type { AuditAction, AuditActorType, AuditLogListItem, AuditLogListQuery, AuditResult, AuditTargetType, Role } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { z } from "zod";
import { findAuditLogs, type AuditLogRow } from "./audit-logs.repository.js";

// `GET /audit-logs` (명세 02 F-ADM-03, 06장 2-6, 화면 `AD-070`, 이슈 #192).
// - 관리자만 봅니다. 라우터의 역할 검사에 더해 여기서도 확인합니다(공통 지킬 것 "권한").
// - 응답 한 줄은 허용 목록(`toListItem`)으로만 만듭니다. `detail`은 싣지 않습니다(contracts `AuditLogListItem`).
// - 감사 로그 열람 자체는 감사 로그에 남기지 않습니다. F-OPS-05의 기록 대상 표와 동작 코드 43개에 감사 로그 열람이 없어서입니다(PR 본문 [제안]).

const Cursor = z.object({ t: z.string().min(1), i: z.uuid() });

export interface AuditLogViewer {
  role: Role;
}

function toListItem(row: AuditLogRow): AuditLogListItem {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    actorType: row.actorType as AuditActorType,
    actorId: row.actorId,
    action: row.action as AuditAction,
    targetType: row.targetType as AuditTargetType | null,
    targetId: row.targetId,
    result: row.result as AuditResult,
  };
}

export async function listAuditLogs(
  db: DbExecutor,
  viewer: AuditLogViewer,
  query: AuditLogListQuery,
): Promise<{ items: AuditLogListItem[]; nextCursor: string | null }> {
  if (viewer.role !== "ADMIN") {
    throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  }
  const after = query.cursor ? decodeCursor(query.cursor, Cursor) : undefined;
  const rows = await findAuditLogs(db, {
    from: query.from,
    to: query.to,
    actorId: query.actorId,
    action: query.action,
    after: after ? { occurredAtText: after.t, id: after.i } : undefined,
    limit: query.limit + 1,
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor = rows.length > query.limit && last ? encodeCursor({ t: last.occurredAtText, i: last.id }) : null;
  return { items: page.map(toListItem), nextCursor };
}
