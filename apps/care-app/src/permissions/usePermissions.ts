import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useServices } from "../session/SessionProvider.js";
import type { PermissionStatus } from "./devicePermissions.js";

const NOTHING = () => () => {};
const NONE = (): PermissionStatus | null => null;

/** 폰 설정의 지금 값. PC 브라우저에서는 늘 `null`입니다. 화면이 뜰 때와 앱이 앞으로 돌아올 때 다시 읽습니다. */
export function usePermissions(): { status: PermissionStatus | null; refresh: () => Promise<PermissionStatus | null> } {
  const { permissions } = useServices();
  const status = useSyncExternalStore(permissions?.subscribe ?? NOTHING, permissions?.snapshot ?? NONE);
  const refresh = useCallback(async () => (permissions ? permissions.refresh() : null), [permissions]);
  useEffect(() => {
    if (!permissions) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void permissions.refresh();
    };
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [permissions]);
  return { status, refresh };
}
