import { Button, ConfirmDialog } from "@ai-care/ui";
import { useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { ROUTES } from "../routes.js";
import { useSession } from "../session/SessionProvider.js";

/**
 * 관리자 웹 틀(명세 05장 9): 왼쪽 메뉴 + 오른쪽 본문, 메뉴 아래에 로그인한 관리자 이름과 로그아웃.
 * PC 배치만 만듭니다. 메뉴는 이 이슈에서 만든 `AD-010` 하나이고, 다른 화면 이슈가 항목을 더합니다.
 */
export function AdminLayout({ children }: { children: ReactNode }) {
  const { me, logout } = useSession();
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
          <NavLink
            to={ROUTES.overview}
            end
            className={({ isActive }) => (isActive ? "font-bold text-fg-primary" : "text-fg")}
          >
            개요
          </NavLink>
        </nav>
        <div className="mt-auto flex flex-col gap-2 border-t border-divider pt-4">
          <p className="text-meta text-fg-subtle">로그인한 관리자</p>
          <p className="font-bold text-fg-strong">{me?.name ?? "-"}</p>
          <Button variant="secondary" size="medium" onClick={() => setConfirming(true)}>
            로그아웃
          </Button>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-6 p-8">{children}</main>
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
