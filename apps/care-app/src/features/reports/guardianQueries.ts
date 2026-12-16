import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { REPORT_LIST_PAGE_SIZE } from "./queries.js";

/** `GD-030`. 열람하고 돌아오면 "새 글" 표시가 사라져야 해서 화면을 열 때마다 다시 읽습니다. */
export function useGuardianReportList() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useInfiniteQuery({
    queryKey: ["guardianReportList", accountId],
    queryFn: ({ pageParam }) => api.listGuardianReports({ limit: REPORT_LIST_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
    refetchOnMount: "always",
  });
}

/** `GD-010` "최근 보고서". 서버가 날짜 최신순으로 주는 전달본의 앞 `limit`건입니다. */
export function useRecentGuardianReports(limit: number) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["guardianReportRecent", accountId, limit],
    queryFn: async () => (await api.listGuardianReports({ limit })).items.slice(0, limit),
    enabled: accountId !== "",
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
}

/** `GD-031`. 연결이 끊긴 뒤에 남은 내용이 보이지 않게 화면을 닫으면 버립니다. */
export function useGuardianReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: ["guardianReport", accountId, reportId],
    queryFn: () => api.getGuardianReport(reportId),
    enabled: accountId !== "" && reportId !== "",
    gcTime: 0,
  });
}
