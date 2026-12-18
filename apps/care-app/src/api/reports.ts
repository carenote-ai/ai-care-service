import {
  GuardianReportDetail as GuardianReportDetailSchema,
  GuardianReportListItem as GuardianReportListItemSchema,
  type GuardianReportDetail,
  type GuardianReportListItem,
  ReportDeliveriesResponse as ReportDeliveriesResponseSchema,
  ReportResendResponse as ReportResendResponseSchema,
  type ReportDeliveriesResponse,
  type ReportDeliveryItem,
  type ReportResendResponse,
  ReportApprovalResponse as ReportApprovalResponseSchema,
  ReportBulkApprovalResponse as ReportBulkApprovalResponseSchema,
  ReportPreviewResponse as ReportPreviewResponseSchema,
  ReportRevisionsResponse as ReportRevisionsResponseSchema,
  ReportRejectionResponse as ReportRejectionResponseSchema,
  ReportRegenerationResponse as ReportRegenerationResponseSchema,
  type ReportRejectionResponse,
  type ReportRegenerationResponse,
  ReportDetail as ReportDetailSchema,
  ReportListItem as ReportListItemSchema,
  type ReportApprovalResponse,
  type ReportBulkApprovalResponse,
  type ReportEditRequest,
  type ReportPreviewAudience,
  type ReportPreviewResponse,
  type ReportRevisionsResponse,
  type ReportDetail,
  type ReportListItem,
  type ReportListQueryInput,
  type IncidentReportSupplement,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

export type { ReportRejectionResponse, ReportRegenerationResponse, ReportDeliveriesResponse, ReportDeliveryItem, ReportResendResponse, ReportApprovalResponse, ReportBulkApprovalResponse, ReportDetail, ReportListItem, ReportPreviewResponse, ReportRevisionsResponse };

export interface ReportListPage {
  items: ReportListItem[];
  nextCursor: string | null;
  /** 만들고 있는 보고서 수(`meta.generatingCount`) */
  generatingCount: number;
}

/** 쿼리 문자열. 값이 없는 거르기는 싣지 않습니다. */
export function reportListSearch(query: ReportListQueryInput): string {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.date) params.set("date", query.date);
  if (query.type) params.set("type", query.type);
  if (query.recipientId) params.set("recipientId", query.recipientId);
  if (query.isTest) params.set("isTest", query.isTest);
  if (query.supplement) params.set("supplement", query.supplement);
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
  return {
    items: page.data.map((row) => parse(ReportListItemSchema, row)),
    nextCursor: page.meta.nextCursor ?? null,
    generatingCount: typeof page.meta.generatingCount === "number" ? page.meta.generatingCount : 0,
  };
}

export interface GuardianReportListPage {
  items: GuardianReportListItem[];
  nextCursor: string | null;
}

/** 보호자 토큰의 `GET /reports`(`GD-030`). 전달받은 보호자용 전달본만 옵니다. */
export async function listGuardianReports(http: Http, query: ReportListQueryInput = {}): Promise<GuardianReportListPage> {
  const page = await http.requestPage<unknown>("GET", `/reports${reportListSearch(query)}`);
  if (!Array.isArray(page.data)) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return { items: page.data.map((row) => parse(GuardianReportListItemSchema, row)), nextCursor: page.meta.nextCursor ?? null };
}

/** 보호자 토큰의 `GET /reports/{reportId}`(`GD-031`). 부르면 처음 열람 시각이 남습니다. */
export async function getGuardianReport(http: Http, reportId: string): Promise<GuardianReportDetail> {
  return parse(GuardianReportDetailSchema, await http.request<unknown>("GET", `/reports/${encodeURIComponent(reportId)}`));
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

const path = (reportId: string) => `/reports/${encodeURIComponent(reportId)}`;

/** `PATCH /reports/{reportId}`. 버전이 다르면 409 `REPORT_VERSION_CONFLICT` */
export async function editReport(http: Http, reportId: string, body: ReportEditRequest): Promise<ReportDetail> {
  return parse(ReportDetailSchema, await http.request<unknown>("PATCH", path(reportId), { body }));
}

/** `GET /reports/{reportId}/revisions` */
export async function listReportRevisions(http: Http, reportId: string): Promise<ReportRevisionsResponse> {
  return parse(ReportRevisionsResponseSchema, await http.request<unknown>("GET", `${path(reportId)}/revisions`));
}

/** `GET /reports/{reportId}/previews`. 사건 보고서는 서버가 그 대상의 "확인함"을 남깁니다. */
export async function previewReport(http: Http, reportId: string, audience: ReportPreviewAudience): Promise<ReportPreviewResponse> {
  return parse(ReportPreviewResponseSchema, await http.request<unknown>("GET", `${path(reportId)}/previews?audience=${audience}`));
}

/** `POST /report-approvals`. 건별 결과가 옵니다. */
export async function approveReports(http: Http, reportIds: string[]): Promise<ReportBulkApprovalResponse> {
  return parse(ReportBulkApprovalResponseSchema, await http.request<unknown>("POST", "/report-approvals", { body: { reportIds } }));
}

/** `POST /reports/{reportId}/rejection` */
export async function rejectReport(http: Http, reportId: string, reason: string): Promise<ReportRejectionResponse> {
  return parse(ReportRejectionResponseSchema, await http.request<unknown>("POST", `${path(reportId)}/rejection`, { body: { reason } }));
}

/**
 * `POST /reports/{reportId}/regeneration`. 보완 완료와 다시 생성입니다. 일일 리포트는 본문이 비어 있고,
 * 반려된 사건 보고서의 보완 완료(#178)는 담당자 입력 칸을 `supplement`로 싣습니다(조치한 담당자만, 아니면 403).
 */
export async function regenerateReport(http: Http, reportId: string, supplement?: IncidentReportSupplement): Promise<ReportRegenerationResponse> {
  return parse(ReportRegenerationResponseSchema, await http.request<unknown>("POST", `${path(reportId)}/regeneration`, { body: supplement ? { supplement } : {} }));
}

/** `GET /reports/{reportId}/deliveries` */
export async function listReportDeliveries(http: Http, reportId: string): Promise<ReportDeliveriesResponse> {
  return parse(ReportDeliveriesResponseSchema, await http.request<unknown>("GET", `${path(reportId)}/deliveries`));
}

/** `POST /reports/{reportId}/deliveries`. 받는 사람은 고를 수 없어 본문이 비어 있습니다. */
export async function resendReport(http: Http, reportId: string): Promise<ReportResendResponse> {
  return parse(ReportResendResponseSchema, await http.request<unknown>("POST", `${path(reportId)}/deliveries`, { body: {} }));
}

/** `GET /report-deliveries/{deliveryId}/attachment`. 기관에 보낸 PDF */
export function getDeliveryAttachment(http: Http, deliveryId: string): Promise<Blob> {
  return http.requestBlob(`/report-deliveries/${encodeURIComponent(deliveryId)}/attachment`);
}
