import { useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 탭 목록에 보이는 최근 건수. 규약 5-3 `limit=20`. */
export const RECIPIENT_TAB_LIMIT = 20;

/** 키의 둘째 칸이 계정이라, 계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다. */
function useAccountQuery<T>(key: readonly unknown[], queryFn: () => Promise<T>, enabled = true) {
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: ["recipients", accountId, ...key], queryFn, enabled: enabled && accountId !== "" });
}

export function useRecipientDetail(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["detail", recipientId], () => api.getRecipientDetail(recipientId));
}

export function useRecipientActivity(recipientId: string, date?: string) {
  const { api } = useServices();
  return useAccountQuery(["activity", recipientId, date ?? "today"], () => api.getRecipientActivity(recipientId, date));
}

export function useRecipientDevices(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["devices", recipientId], () => api.listRecipientDevices(recipientId));
}

export function useRecipientVisitLogs(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["visit-logs", recipientId], () => api.listVisitLogs({ recipientId, limit: RECIPIENT_TAB_LIMIT }));
}

export function useRecipientIncidents(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["incidents", recipientId], () => api.listIncidents({ recipientId, limit: RECIPIENT_TAB_LIMIT }));
}

/** 보고서 목록 API는 사회복지사만 열 수 있습니다(`GET /reports`). */
export function useRecipientReports(recipientId: string, enabled: boolean) {
  const { api } = useServices();
  return useAccountQuery(["reports", recipientId], () => api.listReports({ recipientId, limit: RECIPIENT_TAB_LIMIT }), enabled);
}

/** `ST-040` 보호자 탭(사회복지사): 공유 알림 켜짐 여부는 수정 화면 값(`view=edit`)에서 읽습니다(#958). */
export function useRecipientEditView(recipientId: string, enabled: boolean) {
  const { api } = useServices();
  return useAccountQuery(["edit-view", recipientId], () => api.getRecipientEditView(recipientId), enabled);
}

export function useRecipientGuardians(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["guardians", recipientId], () => api.listRecipientGuardians(recipientId));
}

export function useGuardianInvites(recipientId: string) {
  const { api } = useServices();
  return useAccountQuery(["guardian-invites", recipientId], () => api.listGuardianInvites(recipientId));
}
