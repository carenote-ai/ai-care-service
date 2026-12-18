import { AppFrame, TabBar, type TabItem } from "@ai-care/ui";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useUnreadNotificationCount } from "../features/notifications/queries.js";
import { useIsWide } from "../features/reports/useIsWide.js";
import { menuFor } from "../session/menu.js";
import { useSession } from "../session/SessionProvider.js";

export type AppShellProps = {
  title: ReactNode;
  onBack?: () => void;
  /** 제목 줄 아래 띠(경고 배너 등) */
  banner?: ReactNode;
  /** 폭 768px 이상에서 틀을 넓게 씁니다. PC 전용 배치 화면(`SW-010` 등, 명세 05장 1)만 켭니다. */
  wide?: boolean;
  children: ReactNode;
};

/** 로그인한 사람의 역할에 맞는 메뉴(모바일은 아래 탭, PC는 왼쪽 메뉴)를 붙인 화면 틀. */
export function AppShell({ title, onBack, banner, wide = false, children }: AppShellProps) {
  const { me } = useSession();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isWideScreen = useIsWide();
  const entries = me ? menuFor(me.role, { wide: isWideScreen }) : [];
  // 알림 탭의 읽지 않은 수(홈 요약의 `unreadNotifications`). 알림 메뉴가 없는 화면(돌봄 대상자 등)은 부르지 않습니다.
  const unread = useUnreadNotificationCount(entries.some((e) => e.screenId === "CM-050"));
  const items: TabItem<string>[] = entries.map((e) => ({
    key: e.path,
    label: e.label,
    icon: e.icon,
    ...(e.screenId === "CM-050" && unread > 0 ? { badge: { count: unread, label: `읽지 않은 알림 ${unread}건` } } : {}),
  }));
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
      wide={wide}
      nav={items.length > 0 ? <TabBar items={items} current={current} onSelect={(path) => navigate(path)} /> : undefined}
    >
      {children}
    </AppFrame>
  );
}
