import { useEffect, useRef } from "react";
import { useServices, useSession } from "../session/SessionProvider.js";
import type { OfflineListStore } from "./offlineList.js";
import type { OfflineViewLogQueue } from "./offlineViewLogs.js";

/**
 * 서버 없이 보는 목록을 맞춥니다(명세 F-OPS-07). 담당자(생활지원사·사회복지사)만 저장하고 보호자·관리자·대상자 폰에는 두지 않습니다.
 * - 앱을 켤 때: 기한이 지난 것을 지우고, 로그인 상태면 서버에서 받아 갱신합니다.
 * - 로그인 직후: 같은 길로 갱신합니다(`authenticated`가 되는 때).
 * - 배정 변경 알림(`ASSIGNMENT_CHANGED`)을 받을 때: 다시 받습니다.
 * - 로그아웃·로그인이 풀림: 지웁니다. 서버에 닿지 못하면 있던 목록을 그대로 두고 7일 기한만 지킵니다.
 * - 서버 없이 본 기록(`logs`): 담당자로 로그인해 서버에 닿으면 올립니다(`POST /offline-view-logs`).
 * 승인 전 계정(`me.status`가 `ACTIVE`가 아님)은 서버가 빈 목록을 주므로 따로 거르지 않습니다.
 */
export function OfflineListSync({ store, logs = null }: { store: OfflineListStore | null; logs?: OfflineViewLogQueue | null }) {
  const { api, push } = useServices();
  const { status, me } = useSession();
  const refreshing = useRef(false);
  const isStaff = me?.role === "CARE_WORKER" || me?.role === "SOCIAL_WORKER";

  useEffect(() => {
    if (!store) return;
    void store.purgeIfExpired().catch(() => undefined);
  }, [store]);

  useEffect(() => {
    if (!store) return;
    if (status === "anonymous") void store.clear().catch(() => undefined);
  }, [store, status]);

  // 서버 없이 본 기록은 담당자로 로그인해 서버에 닿으면 올립니다. 올린 것(중복 포함)은 지우고 못 올린 것은 남깁니다.
  useEffect(() => {
    if (!logs || status !== "authenticated" || !isStaff) return;
    void logs.flush((body) => api.recordOfflineViewLog(body)).catch(() => undefined);
  }, [logs, api, status, isStaff]);

  useEffect(() => {
    if (!store || status !== "authenticated") return;
    if (me && !isStaff) {
      // 보호자·관리자 같은 다른 역할로 로그인했으면 앞 사람의 목록을 남기지 않습니다.
      void store.clear().catch(() => undefined);
      return;
    }
    // 로그아웃·사용자 교체로 이 효과가 정리되면 진행 중이던 갱신을 무효로 합니다. 앞 사용자의 응답이 지운 목록을 다시 쓰지 못하게 합니다.
    let cancelled = false;
    const refresh = async () => {
      if (refreshing.current) return;
      refreshing.current = true;
      try {
        const items = await api.listOfflineCache();
        if (!cancelled) await store.replace(items);
      } catch {
        // 받지 못하면 있던 목록을 둡니다. 기한이 지나면 다음에 열 때 지워집니다.
      } finally {
        refreshing.current = false;
      }
    };
    void refresh();
    const unsubscribe = push.subscribe((data) => {
      if (data.type === "ASSIGNMENT_CHANGED") void refresh();
    });
    return () => {
      cancelled = true;
      refreshing.current = false;
      unsubscribe();
    };
  }, [store, api, push, status, me, isStaff]);

  return null;
}
