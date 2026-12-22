import type { IncidentReportSupplement, ReportEditRequest, ReportPreviewAudience, ReportType } from "@ai-care/contracts";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 한 번에 받는 건수. 규약 5-3 `limit=20`. `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다. */
export const REPORT_LIST_PAGE_SIZE = 20;

/** 계정이 다르면 다른 칸이라, 로그아웃·계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다. */
export const reportListKey = (accountId: string) => ["reportList", accountId] as const;
export const reportKey = (accountId: string, reportId: string) => ["report", accountId, reportId] as const;

/** 목록 탭. 상태는 쉼표로 여러 값을 보냅니다(명세 05장 `SW-020`). */
export const REPORT_TABS = [
  { key: "pending", label: "검토 대기", status: "PENDING_REVIEW" },
  { key: "rejected", label: "반려됨", status: "REJECTED" },
  { key: "done", label: "승인·전달 완료", status: "APPROVED,DELIVERED" },
  { key: "failed", label: "전달 실패", status: "DELIVERY_FAILED" },
] as const;
export type ReportTabKey = (typeof REPORT_TABS)[number]["key"];

export interface ReportListFilters {
  tab: ReportTabKey;
  type: ReportType | null;
  date: string | null;
  recipientId: string | null;
}

/** `GET /reports`. 이상 소견 건이 위로 오는 정렬은 서버가 합니다. */
export function useReportList({ tab, type, date, recipientId }: ReportListFilters) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  const status = REPORT_TABS.find((t) => t.key === tab)!.status;
  return useInfiniteQuery({
    queryKey: [...reportListKey(accountId), status, type, date, recipientId],
    queryFn: ({ pageParam }) =>
      api.listReports({
        status,
        limit: REPORT_LIST_PAGE_SIZE,
        ...(type ? { type } : {}),
        ...(date ? { date } : {}),
        ...(recipientId ? { recipientId } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
  });
}

/** 대상자 거르기 칸의 선택지(배정된 대상자 전부) */
export function useReportRecipients() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: ["reportRecipients", accountId], queryFn: () => api.listAllDashboardRecipients(), enabled: accountId !== "" });
}

export function useBulkApprove() {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: (reportIds: string[]) => api.approveReports(reportIds),
    onSettled: () => queryClient.invalidateQueries({ queryKey: reportListKey(accountId) }),
  });
}

export function useEditReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: (body: ReportEditRequest) => api.editReport(reportId, body),
    onSuccess: async (report) => {
      queryClient.setQueryData(reportKey(accountId, reportId), report);
      await queryClient.invalidateQueries({ queryKey: ["reportRevisions", accountId, reportId] });
    },
  });
}

export function useReportRevisions(reportId: string, enabled: boolean) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["reportRevisions", accountId, reportId],
    queryFn: () => api.listReportRevisions(reportId),
    enabled: enabled && accountId !== "",
  });
}

/** 전달본 미리 보기. 열 때마다 다시 받습니다. 키에 버전이 있어 고친 뒤에는 옛 전달본을 쓰지 않습니다. */
export function useReportPreview(reportId: string, version: number, audience: ReportPreviewAudience | null) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["reportPreview", accountId, reportId, version, audience],
    queryFn: () => api.previewReport(reportId, audience!),
    enabled: audience !== null && accountId !== "",
    staleTime: 0,
  });
}

export function useReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: reportKey(accountId, reportId), queryFn: () => api.getReport(reportId), enabled: accountId !== "" });
}

/** 승인. 성공하면 목록을 다시 받고(그 보고서가 빠집니다), 어떤 결과든 이 보고서의 상태를 다시 받습니다. */
export function useApproveReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: () => api.approveReport(reportId),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: reportListKey(accountId) }),
        queryClient.invalidateQueries({ queryKey: reportKey(accountId, reportId) }),
      ]);
    },
  });
}

/** 반려·보완 완료 뒤에는 보고서, 목록, 보완 요청, 홈 건수가 모두 바뀝니다. */
function useInvalidateReport(reportId: string) {
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: reportListKey(accountId) }),
      queryClient.invalidateQueries({ queryKey: reportKey(accountId, reportId) }),
      queryClient.invalidateQueries({ queryKey: supplementKey(accountId) }),
      queryClient.invalidateQueries({ queryKey: ["homeSummary"] }),
    ]);
}

export const supplementKey = (accountId: string) => ["supplementList", accountId] as const;

export function useRejectReport(reportId: string) {
  const { api } = useServices();
  const invalidate = useInvalidateReport(reportId);
  return useMutation({ mutationFn: (reason: string) => api.rejectReport(reportId, reason), onSettled: invalidate });
}

export function useRegenerateReport(reportId: string) {
  const { api } = useServices();
  const invalidate = useInvalidateReport(reportId);
  return useMutation({ mutationFn: (supplement?: IncidentReportSupplement) => (supplement ? api.regenerateReport(reportId, supplement) : api.regenerateReport(reportId)), onSettled: invalidate });
}

/** `ST-070` 보완 요청 목록 */
export function useSupplementList() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useInfiniteQuery({
    queryKey: supplementKey(accountId),
    queryFn: ({ pageParam }) => api.listReports({ supplement: "true", limit: REPORT_LIST_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
  });
}

/** 전달이 끝나기를 기다리는 동안 전달 현황을 다시 받는 간격(ms). */
export const DELIVERY_REFRESH_MS = 3_000;

/**
 * 전달 현황. `PENDING` 줄이 있으면, 또는 방금 승인해서(`waitForFirst`) 줄이 아직 없으면 `DELIVERY_REFRESH_MS`마다 다시 받습니다.
 * 모두 `DELIVERED`·`DELIVERY_FAILED`가 되면 멈춥니다.
 */
export function useReportDeliveries(reportId: string, waitForFirst = false) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["reportDeliveries", accountId, reportId],
    queryFn: () => api.listReportDeliveries(reportId),
    enabled: accountId !== "",
    refetchInterval: (q) => {
      const items = q.state.data?.items;
      if (!items) return false;
      return items.some((item) => item.status === "PENDING") || (waitForFirst && items.length === 0) ? DELIVERY_REFRESH_MS : false;
    },
  });
}

/** 재전송. 어떤 결과든 전달 현황과 보고서 상태를 다시 받습니다. */
export function useResendReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: () => api.resendReport(reportId),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["reportDeliveries", accountId, reportId] }),
        queryClient.invalidateQueries({ queryKey: reportKey(accountId, reportId) }),
        queryClient.invalidateQueries({ queryKey: reportListKey(accountId) }),
      ]);
    },
  });
}
