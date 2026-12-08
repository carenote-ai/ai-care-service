import { useQuery } from "@tanstack/react-query";
import { useServices } from "../../session/SessionProvider.js";

/** 오늘 대상자 목록(대시보드 모양). 생활지원사 홈이 씁니다. */
export function useRecipientDashboard() {
  const { api } = useServices();
  return useQuery({ queryKey: ["recipients", "dashboard"], queryFn: () => api.listDashboardRecipients() });
}

/** 홈 화면용 건수 */
export function useHomeSummary() {
  const { api } = useServices();
  return useQuery({ queryKey: ["users", "me", "summary"], queryFn: () => api.getHomeSummary() });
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
