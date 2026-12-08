import type { VisitLogCreateRequest, VisitLogUpdateRequest } from "@ai-care/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 같은 기록이라도 계정이 다르면 다른 칸입니다(`canEdit`이 사람마다 다름). */
export function visitLogQueryKey(accountId: string, visitLogId: string) {
  return ["visit-logs", accountId, visitLogId] as const;
}

/** 입력 항목 정의. 폼을 열 때마다 서버의 지금 정의를 받습니다. */
export function useVisitLogSchema() {
  const { api } = useServices();
  return useQuery({ queryKey: ["visit-log-schema"], queryFn: () => api.getVisitLogSchema(), staleTime: 0, refetchOnMount: "always" });
}

export function useVisitLog(visitLogId: string | null) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: visitLogQueryKey(accountId, visitLogId ?? ""),
    queryFn: () => api.getVisitLog(visitLogId!),
    enabled: accountId !== "" && visitLogId !== null && visitLogId !== "",
  });
}

/** 저장·수정·취소 뒤 홈의 "오늘 안부확인"과 기록 상세를 다시 받습니다. */
function useInvalidateAfterChange() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["recipients"] });
    void queryClient.invalidateQueries({ queryKey: ["visit-logs"] });
  };
}

export function useCreateVisitLog() {
  const { api } = useServices();
  const invalidate = useInvalidateAfterChange();
  return useMutation({ mutationFn: (body: VisitLogCreateRequest) => api.createVisitLog(body), onSuccess: invalidate });
}

export function useUpdateVisitLog(visitLogId: string) {
  const { api } = useServices();
  const invalidate = useInvalidateAfterChange();
  return useMutation({ mutationFn: (body: VisitLogUpdateRequest) => api.updateVisitLog(visitLogId, body), onSuccess: invalidate });
}

export function useCancelVisitLog(visitLogId: string) {
  const { api } = useServices();
  const invalidate = useInvalidateAfterChange();
  return useMutation({ mutationFn: () => api.cancelVisitLog(visitLogId), onSuccess: invalidate });
}
