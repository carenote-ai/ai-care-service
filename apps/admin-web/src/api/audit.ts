// 감사 로그(`AD-070`, 이슈 #192) 호출. 경로·쿼리는 명세 06장 2-6과 `@ai-care/contracts`의 `AuditLogListQuery`를 따릅니다.
import { AuditLogListItem, type AuditAction } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/**
 * 화면이 받는 감사 로그 한 줄. contracts `AuditLogListItem`에서 `action`만 문자열로 넓힙니다.
 * DB `audit_logs.action`은 자유 문자열이고 행은 고칠 수 없어, 기록 쪽에 코드가 먼저 더해지거나 옛 코드가 남아 있어도
 * 그 줄 하나 때문에 쪽 전체를 버리지 않게 합니다(규약 5-3 "받는 쪽은 옛 형식과 새 형식을 둘 다 읽습니다", 검토 #458 중요 2).
 * 계약(#456)은 그대로 둡니다. 모르는 코드는 화면이 코드 문자열 그대로 보입니다.
 */
// contracts 타입은 `looseObject`라 색인 서명이 있어 `Omit`을 쓰면 칸 타입이 사라집니다. 아는 칸만 `Pick`으로 고릅니다.
export type AuditLogRow = Pick<AuditLogListItem, "id" | "occurredAt" | "actorType" | "actorId" | "targetType" | "targetId" | "result"> & { action: string };

const RowsWithoutAction = AuditLogListItem.omit({ action: true }).array();

/** `parsed`에 넘기는 검사. `action`은 빈 문자열이 아닌 문자열이면 받고, 나머지 칸은 contracts 그대로 검사합니다. */
const AuditLogRows = {
  safeParse(value: unknown): { success: true; data: AuditLogRow[] } | { success: false } {
    const result = RowsWithoutAction.safeParse(value);
    if (!result.success) return { success: false };
    const rows = result.data as Array<Omit<AuditLogRow, "action"> & { action?: unknown }>;
    if (!rows.every((row) => typeof row.action === "string" && row.action !== "")) return { success: false };
    return { success: true, data: rows as AuditLogRow[] };
  },
};

/** 감사 로그 목록 한 쪽 */
export interface AuditLogPage {
  items: AuditLogRow[];
  nextCursor: string | null;
}

/** 필터. 모두 선택이고, 보낸 것은 모두 맞는 줄만 옵니다. */
export interface AuditLogFilter {
  /** 이 시각 이상(오프셋을 붙인 ISO 8601) */
  from?: string;
  /** 이 시각 미만(오프셋을 붙인 ISO 8601) */
  to?: string;
  /** 사용자 ID */
  actorId?: string;
  action?: AuditAction;
}

/** 목록 한 쪽의 개수. 규약 5-3의 기본값(20)입니다. */
export const AUDIT_LOG_PAGE_SIZE = 20;

export interface AuditApi {
  /** `GET /audit-logs` (관리자). 커서 방식입니다. */
  listAuditLogs(filter: AuditLogFilter, cursor?: string | null): Promise<AuditLogPage>;
}

export function createAuditApi({ authed }: ApiHttp): AuditApi {
  return {
    async listAuditLogs(filter, cursor) {
      const query = new URLSearchParams({ limit: String(AUDIT_LOG_PAGE_SIZE) });
      if (filter.from) query.set("from", filter.from);
      if (filter.to) query.set("to", filter.to);
      if (filter.actorId) query.set("actorId", filter.actorId);
      if (filter.action) query.set("action", filter.action);
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/audit-logs?${query.toString()}`);
      return { items: parsed(AuditLogRows, page.data), nextCursor: page.meta.nextCursor ?? null };
    },
  };
}
