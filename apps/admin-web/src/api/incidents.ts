// 사건·모의 119·발송 실패(`AD-060`~`AD-062`) 호출. 이 화면을 연결하는 PR이 이 파일의 인터페이스와 구현만 고칩니다.
// 인터페이스에 메서드를 더하고, `createIncidentsApi`가 돌려주는 객체에 구현을 더하세요. `api/index.ts`는 고치지 않습니다.
// 경로·응답은 명세 02 F-ADM-02, 06장과 `@ai-care/contracts`(incidents·notifications·data)를 따릅니다(이슈 #137).
import {
  EmergencyCallDetail,
  EmergencyCallListItem,
  FailedNotificationListItem,
  IncidentListItem,
  TimelineEntry,
  type EscalationPhase,
  type IncidentStatus,
  type IncidentType,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const INCIDENT_HISTORY_PAGE_SIZE = 20;

export interface HistoryPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** 사건 모니터의 필터. 비운 칸은 보내지 않습니다. */
export interface AdminIncidentFilter {
  status?: IncidentStatus;
  type?: IncidentType;
  nextPhase?: EscalationPhase;
  /** 거짓이면 테스트 사건을 뺍니다. 보내지 않으면 테스트 사건도 나옵니다(명세 06장 1). */
  includeTest: boolean;
}

export interface IncidentsApi {
  /** `GET /incidents` (관리자: 기관 전체). 커서 방식입니다. 상세 주소·전화번호는 오지 않습니다. */
  listAdminIncidents(filter: AdminIncidentFilter, cursor?: string | null): Promise<HistoryPage<IncidentListItem>>;
  /** `GET /incidents/{incidentId}/timeline`. 시간순 줄. 이름·주소는 오지 않습니다. */
  getIncidentTimeline(incidentId: string): Promise<TimelineEntry[]>;
  /** `GET /emergency-calls` (관리자). 최신순 커서. 신고 내용(주소)은 오지 않습니다. `incidentId`를 주면 그 사건의 접수만. */
  listEmergencyCalls(options?: { incidentId?: string | null; cursor?: string | null }): Promise<HistoryPage<EmergencyCallListItem>>;
  /** `GET /emergency-calls/{emergencyCallId}` (관리자). 신고 내용(이름·주소 등)이 오고, 부를 때마다 서버가 감사 로그를 남깁니다. */
  getEmergencyCall(emergencyCallId: string): Promise<EmergencyCallDetail>;
  /** `GET /notifications?status=FAILED` (관리자). 최신순 커서. 알림 문구는 오지 않습니다. */
  listFailedNotifications(cursor?: string | null): Promise<HistoryPage<FailedNotificationListItem>>;
}

export function createIncidentsApi({ authed }: ApiHttp): IncidentsApi {
  async function page<T>(schema: Parameters<typeof parsed<T[]>>[0], path: string, query: URLSearchParams, cursor?: string | null): Promise<HistoryPage<T>> {
    query.set("limit", String(INCIDENT_HISTORY_PAGE_SIZE));
    if (cursor) query.set("cursor", cursor);
    const result = await authed.requestPage<unknown>("GET", `${path}?${query.toString()}`);
    return { items: parsed(schema, result.data), nextCursor: result.meta.nextCursor ?? null };
  }

  return {
    listAdminIncidents(filter, cursor) {
      const query = new URLSearchParams();
      if (filter.status) query.set("status", filter.status);
      if (filter.type) query.set("type", filter.type);
      if (filter.nextPhase) query.set("nextPhase", filter.nextPhase);
      if (!filter.includeTest) query.set("isTest", "false");
      return page(IncidentListItem.array(), "/incidents", query, cursor);
    },
    async getIncidentTimeline(incidentId) {
      return parsed(TimelineEntry.array(), await authed.request<unknown>("GET", `/incidents/${encodeURIComponent(incidentId)}/timeline`));
    },
    listEmergencyCalls(options = {}) {
      const query = new URLSearchParams();
      if (options.incidentId) query.set("incidentId", options.incidentId);
      return page(EmergencyCallListItem.array(), "/emergency-calls", query, options.cursor);
    },
    async getEmergencyCall(emergencyCallId) {
      return parsed(EmergencyCallDetail, await authed.request<unknown>("GET", `/emergency-calls/${encodeURIComponent(emergencyCallId)}`));
    },
    listFailedNotifications(cursor) {
      return page(FailedNotificationListItem.array(), "/notifications", new URLSearchParams({ status: "FAILED" }), cursor);
    },
  };
}
