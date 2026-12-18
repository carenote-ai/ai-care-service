import type { NotificationChannel } from "@ai-care/contracts";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { HOME_SUMMARY_KEY, useHomeSummary } from "../home/queries.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 한 번에 받는 건수. 규약 5-3 `limit=20`. `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다. */
export const NOTIFICATION_PAGE_SIZE = 20;

/** 계정이 다르면 다른 칸이라, 로그아웃·계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다. */
export const notificationInboxKey = (accountId: string) => ["notifications", "inbox", accountId] as const;

/** `GET /notifications`(내 알림함). 긴급·일반 탭마다 따로 받습니다. */
export function useNotificationInbox(channel: NotificationChannel) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useInfiniteQuery({
    queryKey: [...notificationInboxKey(accountId), channel],
    queryFn: ({ pageParam }) => api.listNotifications({ channel, limit: NOTIFICATION_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
    // 다른 화면에 갔다 오면 새 알림이 보이게 들어올 때마다 다시 받습니다.
    refetchOnMount: "always",
  });
}

/** 탭 아이콘에 보일 읽지 않은 알림 수. 홈 요약의 `unreadNotifications`입니다(#158). 메뉴에 알림이 없는 역할은 부르지 않습니다. */
export function useUnreadNotificationCount(enabled: boolean): number {
  const summary = useHomeSummary({ enabled });
  return enabled ? (summary.data?.unreadNotifications ?? 0) : 0;
}

/**
 * 사건이 아닌 알림을 눌러 도착 화면을 열 때의 열람(`READ`) 보고(G-57, 풀스택 결정 2026-12-05). 로그인 토큰으로 부릅니다.
 * 사건 알림은 사건 화면이 보고하므로 여기서 부르지 않습니다(알림함은 열람 보고가 아닙니다, #126·#127).
 * 실패해도 화면 이동은 막지 않습니다. 끝나면 목록과 읽지 않은 수를 다시 받습니다.
 */
export function useReportNotificationRead() {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: (notificationId: string) => api.reportNotificationEvent(notificationId, { status: "READ", occurredAt: new Date().toISOString() }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: notificationInboxKey(accountId) });
      void queryClient.invalidateQueries({ queryKey: HOME_SUMMARY_KEY });
    },
  });
}
