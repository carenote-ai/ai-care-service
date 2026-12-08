// 안부확인 입력 API (명세 04 F-VLOG-01·02·05, 06장 3-6, 이슈 #114 계약). 응답은 contracts 스키마로 확인하고, 맞지 않으면 오류 상태로 던집니다.
import {
  VisitLogCancellationResponse,
  VisitLogDetail,
  VisitLogSaveResponse,
  VisitLogSchemaResponse,
  type VisitLogCreateRequest,
  type VisitLogUpdateRequest,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

const path = (visitLogId: string) => `/visit-logs/${encodeURIComponent(visitLogId)}`;

/** 현재 입력 항목 정의(`GET /visit-log-schema`). 폼은 이 값으로 칸을 그립니다. */
export async function getVisitLogSchema(http: Http): Promise<VisitLogSchemaResponse> {
  return parse(VisitLogSchemaResponse, await http.request<unknown>("GET", "/visit-log-schema"));
}

/**
 * 저장(`POST /visit-logs`). 규칙 위반 400, 배정 아님 403, 같은 날짜 확정 기록이 있으면 409 `VISIT_LOG_DUPLICATE`(`details.existingVisitLogId`)가
 * `ApiError`로 던져집니다. 409를 받은 뒤에는 고른 `duplicateResolution`을 담아 다시 부릅니다.
 */
export async function createVisitLog(http: Http, body: VisitLogCreateRequest): Promise<VisitLogSaveResponse> {
  return parse(VisitLogSaveResponse, await http.request<unknown>("POST", "/visit-logs", { body }));
}

/** 기록 1건(`GET /visit-logs/{visitLogId}`). `myPermissions.canEdit`으로 수정·취소 버튼을 정합니다. */
export async function getVisitLog(http: Http, visitLogId: string): Promise<VisitLogDetail> {
  return parse(VisitLogDetail, await http.request<unknown>("GET", path(visitLogId)));
}

/** 수정(`PATCH /visit-logs/{visitLogId}`). 작성자만, 그 날짜 일일 리포트 승인 전까지. */
export async function updateVisitLog(http: Http, visitLogId: string, body: VisitLogUpdateRequest): Promise<VisitLogDetail> {
  return parse(VisitLogDetail, await http.request<unknown>("PATCH", path(visitLogId), { body }));
}

/** 취소(`POST /visit-logs/{visitLogId}/cancellation`). 지우지 않고 `CANCELLED`로 남습니다. */
export async function cancelVisitLog(http: Http, visitLogId: string): Promise<VisitLogCancellationResponse> {
  return parse(VisitLogCancellationResponse, await http.request<unknown>("POST", `${path(visitLogId)}/cancellation`));
}
