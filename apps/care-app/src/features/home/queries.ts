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
