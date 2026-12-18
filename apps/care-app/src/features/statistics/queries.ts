import type { StatisticsQueryInput } from "@ai-care/contracts";
import { useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 계정이 다르면 다른 칸이라, 계정 전환 뒤에 늦게 온 응답이 섞이지 않습니다. */
export const statisticsKey = (accountId: string, query: StatisticsQueryInput) => ["statistics", accountId, query.from, query.to] as const;

/** `GET /statistics` (사회복지사). */
export function useStatistics(query: StatisticsQueryInput) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: statisticsKey(accountId, query), queryFn: () => api.getStatistics(query), enabled: accountId !== "" });
}
