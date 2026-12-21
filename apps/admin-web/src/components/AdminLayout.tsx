import { Button, ConfirmDialog, ListState } from "@ai-care/ui";
import { Suspense, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { HIDE_UNREADY_MENU, MENU, SCREENS } from "../screens.js";
import { useSession } from "../session/SessionProvider.js";
import { ScreenErrorBoundary } from "./ScreenErrorBoundary.js";

/**
 * 관리자 웹 틀(명세 05장 9): 왼쪽 메뉴 + 오른쪽 본문, 메뉴 아래에 로그인한 관리자 이름과 로그아웃.
 * 본문 자리는 오류 경계(`ScreenErrorBoundary`)로 감싸 화면 하나의 오류가 앱 전체를 하얗게 만들지 않게 합니다(#1008).
 * PC 배치만 만듭니다. 메뉴는 `screens.tsx`의 `MENU`(명세 05장 1의 13개)에서 오고, 본문은 연결 표가 고른 화면입니다(`Outlet`).
 */
const MENU_ITEMS = MENU.filter((item) => item.ready || !HIDE_UNREADY_MENU).map((item) => ({
  ...item,
  path: SCREENS.find((s) => s.id === item.screen)?.path ?? "/",
}));

export function AdminLayout() {
  const { me, logout } = useSession();
  const location = useLocation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onLogout() {
    setBusy(true);
    try {
      await logout();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <div className="flex min-h-screen bg-page-gray text-body text-fg">
      <aside className="flex w-64 shrink-0 flex-col gap-6 border-r border-border bg-surface p-6">
        <p className="text-title font-bold text-fg-strong">돌봄노트 관리자</p>
        <nav aria-label="관리자 메뉴" className="flex flex-col gap-2">
          {MENU_ITEMS.map((item) => (
            <NavLink
              key={item.screen}
              to={item.path}
              end={item.path === "/"}
              className={({ isActive }) => (isActive ? "font-bold text-fg-primary" : "text-fg")}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-2 border-t border-divider pt-4">
          <p className="text-meta text-fg-subtle">로그인한 관리자</p>
          <p className="font-bold text-fg-strong">{me?.name ?? "-"}</p>
          <Button variant="secondary" size="medium" onClick={() => setConfirming(true)}>
            로그아웃
          </Button>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-6 p-8">
        <ScreenErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<ListState state="loading" />}>
            <Outlet />
          </Suspense>
        </ScreenErrorBoundary>
      </main>
      <ConfirmDialog
        open={confirming}
        title="로그아웃할까요?"
        confirmLabel="로그아웃"
        onConfirm={onLogout}
        onCancel={() => setConfirming(false)}
        busy={busy}
      >
        다시 들어오려면 로그인 ID와 비밀번호를 입력해야 합니다.
      </ConfirmDialog>
    </div>
  );
}
