import { useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 사회복지사의 대상자 목록·수정 화면 값(`SW-050`·`SW-051`, 이슈 #485). 키의 둘째 칸이 계정이라 계정을 바꾼 뒤 섞이지 않습니다. */
export const MANAGED_RECIPIENTS_KEY = "managed-recipients";

export function useManagedRecipients() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: [MANAGED_RECIPIENTS_KEY, accountId, "list"], queryFn: () => api.listManagedRecipients(), enabled: accountId !== "" });
}

export function useRecipientEditView(recipientId: string | undefined) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: [MANAGED_RECIPIENTS_KEY, accountId, "edit", recipientId],
    queryFn: () => api.getRecipientEditView(recipientId!),
    enabled: accountId !== "" && recipientId !== undefined,
    // 수정 화면은 열 때마다 서버의 지금 값으로 채웁니다(다른 사람이 고쳤을 수 있음).
    staleTime: 0,
    gcTime: 0,
  });
}

/** `SW-052` 배정 후보(같은 기관의 활성 생활지원사·사회복지사, #957). 열 때마다 서버의 지금 값을 받습니다. */
export function useAssignableStaff(recipientId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: [MANAGED_RECIPIENTS_KEY, accountId, "assignable-staff", recipientId],
    queryFn: () => api.listAssignableStaff(recipientId),
    enabled: accountId !== "" && recipientId !== "",
    staleTime: 0,
    gcTime: 0,
  });
}

/** `SW-052` 지금 배정. 키는 `ST-040` 체크리스트와 같아 저장 뒤 함께 새로 받습니다. */
export function useCurrentAssignments(recipientId: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: ["recipients", "assignments", recipientId],
    queryFn: () => api.listRecipientAssignments(recipientId),
    enabled: recipientId !== "",
    staleTime: 0,
  });
}
