import type { UserAbsenceRequest } from "@ai-care/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 계정마다 다른 칸이라 계정을 바꾼 뒤 늦게 온 응답이 섞이지 않습니다. */
export const absenceKey = (accountId: string) => ["users", "me", "absence", accountId] as const;

/** `GET /users/me/absence` (생활지원사·사회복지사, F-RCP-06). */
export function useMyAbsence(enabled: boolean) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: absenceKey(accountId), queryFn: () => api.getMyAbsence(), enabled: enabled && accountId !== "" });
}

/** 부재 설정·해제. 성공하면 서버 값으로 칸을 바꿉니다. */
export function useSaveAbsence() {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const key = absenceKey(me?.id ?? "");
  const set = useMutation({
    mutationFn: (body: UserAbsenceRequest) => api.setMyAbsence(body),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const clear = useMutation({
    mutationFn: () => api.clearMyAbsence(),
    onSuccess: () => queryClient.setQueryData(key, null),
  });
  return { set, clear };
}
