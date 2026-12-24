import { useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 오늘 대상자 목록(대시보드 모양). 생활지원사 홈이 씁니다. */
export function useRecipientDashboard() {
  const { api } = useServices();
  return useQuery({ queryKey: ["recipients", "dashboard"], queryFn: () => api.listDashboardRecipients() });
}

/** 준비 중 대상자(`CW-010` "운영 준비 중" 구역). 키가 대시보드 키로 시작해 대시보드를 다시 받을 때 함께 다시 받습니다. */
export function usePreparingRecipients() {
  const { api } = useServices();
  return useQuery({ queryKey: ["recipients", "dashboard", "preparing"], queryFn: () => api.listPreparingRecipients() });
}

/** 홈 요약(`GET /users/me/summary`)의 질의 키. 읽지 않은 알림 수를 바꾸는 쪽이 이 키를 다시 받게 합니다. */
export const HOME_SUMMARY_KEY = ["users", "me", "summary"] as const;

/**
 * 홈 "추출 확인" 타일이 1건일 때 열 문서(#1162). 새 API 없이 안부확인 목록(`GET /visit-logs`, 확인 전이 위)에서
 * 내가 PDF에서 읽은 확인 전 기록의 첫 줄을 고릅니다. 못 찾으면 `null`이고, 타일은 `CW-040`으로 갑니다.
 * 키가 목록과 같은(`visit-logs`, 계정) 묶음이라 확인 완료·버리기 뒤 목록과 함께 다시 받습니다.
 */
export function usePendingExtractionDocument({ enabled }: { enabled: boolean }) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["visit-logs", accountId, "pending-extraction"],
    queryFn: async () => {
      const page = await api.listVisitLogs({ status: "DRAFT", source: "PDF", limit: 20 });
      for (const item of page.items) if (item.kind === "RECORD" && item.isMine && item.documentId !== null) return item.documentId;
      return null;
    },
    enabled: enabled && accountId !== "",
  });
}

/** 홈 화면용 건수 */
export function useHomeSummary({ enabled = true }: { enabled?: boolean } = {}) {
  const { api } = useServices();
  return useQuery({ queryKey: HOME_SUMMARY_KEY, queryFn: () => api.getHomeSummary(), enabled });
}

/**
 * 보호자 홈의 어르신 목록. 화면에 들어올 때와 앱이 다시 앞으로 올 때 받습니다(주기적으로 다시 받지 않습니다).
 * 앱 기본값은 창 포커스 때 다시 받지 않으므로 이 질의만 `always`로 켭니다.
 */
export function useGuardianRecipients() {
  const { api } = useServices();
  return useQuery({
    queryKey: ["recipients", "guardian"],
    queryFn: () => api.listGuardianRecipients(),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
}
