import type { DuplicateResolution } from "@ai-care/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServices } from "../../session/SessionProvider.js";

/**
 * 문서 추출 상태. 화면이 켜져 있는 동안 자동으로 다시 받지 않습니다(간격 숫자가 설정에 없음, #152 중간발표 범위).
 * 사람이 "다시 확인"을 누를 때만 `refetch`합니다.
 */
export function useDocument(documentId: string | undefined, options: { fetchOnMount?: boolean } = {}) {
  const { api } = useServices();
  return useQuery({
    queryKey: ["documents", documentId],
    queryFn: () => api.getDocument(documentId!),
    // `CW-030`은 올린 직후에 받지 않고 "다시 확인"을 누를 때 처음 받습니다(`enabled`가 거짓이어도 `refetch`는 부를 수 있음).
    enabled: documentId !== undefined && (options.fetchOnMount ?? true),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useUploadDocument() {
  const { api } = useServices();
  return useMutation({ mutationFn: (input: { recipientId: string; file: File }) => api.uploadDocument(input.recipientId, input.file) });
}

export function useConfirmVisitLog() {
  const { api } = useServices();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { visitLogId: string; duplicateResolution: DuplicateResolution | null }) => api.confirmVisitLog(input.visitLogId, input.duplicateResolution),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["users", "me", "summary"] });
      void queryClient.invalidateQueries({ queryKey: ["visit-logs"] });
      void queryClient.invalidateQueries({ queryKey: ["recipients"] });
    },
  });
}
