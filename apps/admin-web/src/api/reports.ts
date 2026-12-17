// 보고서·안부확인 조회(`AD-063`, 명세 04 F-RPT-04·F-VLOG-08, 부록 B 16번·112번, 이슈 #155) 호출.
// 관리자 응답은 서버가 민감 항목(건강 상세·감지 근거·메모 원문)을 이미 빼고 줍니다(#141·#139). 펼치기는 사유를 실어 따로 부르고(#154), 서버가 사유와 함께 감사 로그를 남깁니다.
// `api/index.ts`는 고치지 않습니다. 호출 이름은 다른 기능 파일과 겹치지 않게 `Report`·`VisitLog`를 붙입니다.
import {
  AdminReportDetail,
  ReportListItem,
  ReportSensitiveView,
  VisitLogAdminDetail,
  VisitLogListItem,
  VisitLogSensitiveView,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 한 번에 받는 줄 수(규약 커서 목록 기본값). */
export const REPORT_VIEW_PAGE_SIZE = 20;

export interface ReportViewPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ReportsApi {
  /** `GET /reports`. 관리자는 기관의 보고서 목록입니다(본문 없음). */
  listAdminReports(cursor?: string | null): Promise<ReportViewPage<ReportListItem>>;
  /** `GET /reports/{reportId}`. 관리자 토큰이라 민감 항목을 뺀 상세입니다. 서버가 열람을 감사 로그에 남깁니다. */
  getAdminReport(reportId: string): Promise<AdminReportDetail>;
  /** `POST /reports/{reportId}/sensitive-views`. 사유를 실어 가린 구성을 받습니다. */
  revealReportSensitive(reportId: string, reason: string): Promise<ReportSensitiveView>;
  /** `GET /visit-logs`. 관리자는 모든 대상자의 기록을 읽기만 합니다. */
  listAdminVisitLogs(cursor?: string | null): Promise<ReportViewPage<VisitLogListItem>>;
  /** `GET /visit-logs/{visitLogId}`. 관리자 토큰이라 메모 원문·체온·혈압이 없는 상세입니다. */
  getAdminVisitLog(visitLogId: string): Promise<VisitLogAdminDetail>;
  /** `POST /visit-logs/{visitLogId}/sensitive-views`. 사유를 실어 메모 원문·체온·혈압을 받습니다. */
  revealVisitLogSensitive(visitLogId: string, reason: string): Promise<VisitLogSensitiveView>;
}

export function createReportsApi({ authed }: ApiHttp): ReportsApi {
  async function page<T>(schema: Parameters<typeof parsed<T[]>>[0], path: string, cursor?: string | null): Promise<ReportViewPage<T>> {
    const query = new URLSearchParams({ limit: String(REPORT_VIEW_PAGE_SIZE) });
    if (cursor) query.set("cursor", cursor);
    const result = await authed.requestPage<unknown>("GET", `${path}?${query.toString()}`);
    return { items: parsed(schema, result.data), nextCursor: result.meta.nextCursor ?? null };
  }

  return {
    listAdminReports(cursor) {
      return page(ReportListItem.array(), "/reports", cursor);
    },
    async getAdminReport(reportId) {
      return parsed(AdminReportDetail, await authed.request<unknown>("GET", `/reports/${encodeURIComponent(reportId)}`));
    },
    async revealReportSensitive(reportId, reason) {
      return parsed(ReportSensitiveView, await authed.request<unknown>("POST", `/reports/${encodeURIComponent(reportId)}/sensitive-views`, { body: { reason } }));
    },
    listAdminVisitLogs(cursor) {
      return page(VisitLogListItem.array(), "/visit-logs", cursor);
    },
    async getAdminVisitLog(visitLogId) {
      return parsed(VisitLogAdminDetail, await authed.request<unknown>("GET", `/visit-logs/${encodeURIComponent(visitLogId)}`));
    },
    async revealVisitLogSensitive(visitLogId, reason) {
      return parsed(VisitLogSensitiveView, await authed.request<unknown>("POST", `/visit-logs/${encodeURIComponent(visitLogId)}/sensitive-views`, { body: { reason } }));
    },
  };
}
