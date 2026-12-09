// 감사 로그(`AD-070`, 이슈 #192) 호출. 경로·쿼리는 명세 06장 2-6과 `@ai-care/contracts`의 `AuditLogListQuery`를 따릅니다.
import { AuditLogListItem, type AuditAction } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 감사 로그 목록 한 쪽 */
export interface AuditLogPage {
  items: AuditLogListItem[];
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
      return { items: parsed(AuditLogListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
  };
}
