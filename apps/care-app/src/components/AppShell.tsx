import { AppFrame, TabBar, type TabItem } from "@ai-care/ui";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { menuFor } from "../session/menu.js";
import { useSession } from "../session/SessionProvider.js";

export type AppShellProps = {
  title: ReactNode;
  onBack?: () => void;
  /** 제목 줄 아래 띠(경고 배너 등) */
  banner?: ReactNode;
  children: ReactNode;
};

/** 로그인한 사람의 역할에 맞는 메뉴(모바일은 아래 탭, PC는 왼쪽 메뉴)를 붙인 화면 틀. */
export function AppShell({ title, onBack, banner, children }: AppShellProps) {
  const { me } = useSession();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const entries = me ? menuFor(me.role) : [];
  const items: TabItem<string>[] = entries.map((e) => ({ key: e.path, label: e.label, icon: e.icon }));
  // 가장 긴 경로가 맞는 항목을 고른 탭으로 봅니다(`/cw/visit-logs/new`는 `/cw/visit-logs`).
  const current =
    entries
      .filter((e) => pathname === e.path || pathname.startsWith(`${e.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]?.path ?? "";
  return (
    <AppFrame
      title={title}
      onBack={onBack}
      banner={banner}
      nav={items.length > 0 ? <TabBar items={items} current={current} onSelect={(path) => navigate(path)} /> : undefined}
    >
      {children}
    </AppFrame>
  );
}
