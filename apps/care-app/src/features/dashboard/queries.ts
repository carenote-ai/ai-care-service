import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 대시보드 쿼리의 키. 계정이 다르면 다른 칸이라 로그아웃·계정 전환 뒤 늦게 온 응답이 섞이지 않습니다. */
export function dashboardKey(accountId: string) {
  return ["dashboard", accountId] as const;
}

/**
 * 사회복지사 대시보드(`SW-010`): 배정된 대상자 전부와 상단 요약. `INCIDENT_UPDATED`를 받으면(사건이 생기거나 상태가 바뀌면)
 * 새로 고침 없이 다시 받습니다(명세 04 F-MON-01 5번). 다시 받는 동안과 실패했을 때도 이미 받은 카드는 그대로 보입니다.
 */
export function useDashboard() {
  const { api, realtime } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  const query = useQuery({ queryKey: dashboardKey(accountId), queryFn: () => api.getDashboard(), enabled: accountId !== "" });
  useEffect(
    () => realtime.subscribe(() => void queryClient.invalidateQueries({ queryKey: dashboardKey(accountId) })),
    [realtime, queryClient, accountId],
  );
  return query;
}
