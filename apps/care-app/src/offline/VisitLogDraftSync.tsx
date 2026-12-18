import { useEffect } from "react";
import { useSession } from "../session/SessionProvider.js";
import type { VisitLogDraftStore } from "./visitLogDraft.js";

/**
 * 안부확인 입력 임시 저장의 기한과 주인을 지킵니다(명세 04 F-VLOG-06, #186).
 * - 앱을 켤 때: `retention.draft_hour`가 지난 것을 지웁니다.
 * - 로그인했을 때: 다른 사람이 쓴 임시 저장이면 지웁니다(`load`가 지움).
 * 로그아웃 때 지우는 것은 `SessionProvider`의 `logout`이 하고, 저장에 성공했을 때 지우는 것은 입력 폼이 합니다.
 */
export function VisitLogDraftSync({ store }: { store: VisitLogDraftStore | null }) {
  const { status, me } = useSession();
  const userId = status === "authenticated" ? (me?.id ?? null) : null;

  useEffect(() => {
    if (!store) return;
    void store.purgeIfExpired().catch(() => undefined);
  }, [store]);

  useEffect(() => {
    if (!store || !userId) return;
    void store.load(userId).catch(() => undefined);
  }, [store, userId]);

  return null;
}
