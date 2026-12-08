import {
  ReportApprovalResponse as ReportApprovalResponseSchema,
  ReportDetail as ReportDetailSchema,
  ReportListItem as ReportListItemSchema,
  type ReportApprovalResponse,
  type ReportDetail,
  type ReportListItem,
  type ReportListQueryInput,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

export type { ReportApprovalResponse, ReportDetail, ReportListItem };

export interface ReportListPage {
  items: ReportListItem[];
  nextCursor: string | null;
}

/** 쿼리 문자열. 값이 없는 거르기는 싣지 않습니다. */
export function reportListSearch(query: ReportListQueryInput): string {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.type) params.set("type", query.type);
  if (query.recipientId) params.set("recipientId", query.recipientId);
  if (query.isTest) params.set("isTest", query.isTest);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** 응답이 contracts 형식과 다르면 화면을 그리지 않고 `NetworkError`로 던집니다(잘못된 본문을 승인 근거로 삼지 않도록). */
function parse<T>(schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } }, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** `GET /reports` (커서 방식). 다음 쪽은 응답 `meta.nextCursor`를 `cursor`로 보냅니다. */
export async function listReports(http: Http, query: ReportListQueryInput = {}): Promise<ReportListPage> {
  const page = await http.requestPage<unknown>("GET", `/reports${reportListSearch(query)}`);
  if (!Array.isArray(page.data)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return { items: page.data.map((row) => parse(ReportListItemSchema, row)), nextCursor: page.meta.nextCursor ?? null };
}

/** `GET /reports/{reportId}` */
export async function getReport(http: Http, reportId: string): Promise<ReportDetail> {
  return parse(ReportDetailSchema, await http.request<unknown>("GET", `/reports/${encodeURIComponent(reportId)}`));
}

/** `POST /reports/{reportId}/approval` (본문 없음). 409는 서버 문구가 담긴 `ApiError`로 옵니다. */
export async function approveReport(http: Http, reportId: string): Promise<ReportApprovalResponse> {
  return parse(
    ReportApprovalResponseSchema,
    await http.request<unknown>("POST", `/reports/${encodeURIComponent(reportId)}/approval`, { body: {} }),
  );
}
