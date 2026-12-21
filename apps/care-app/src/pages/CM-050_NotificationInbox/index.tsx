import type { NotificationChannel, NotificationInboxItem } from "@ai-care/contracts";
import { Badge, Button, Card, ForbiddenNotice, Icon, ListState, Tabs, formatKstDateTime } from "@ai-care/ui";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { isIncidentNotification, targetOf } from "../../features/notifications/destination.js";
import { useNotificationInbox, useReportNotificationRead } from "../../features/notifications/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

const TABS: ReadonlyArray<{ key: NotificationChannel; label: string; empty: string }> = [
  { key: "EMERGENCY", label: "긴급", empty: "긴급 알림이 없습니다." },
  { key: "GENERAL", label: "일반", empty: "일반 알림이 없습니다." },
];

/** 한 탭의 목록. 읽지 않은 알림은 제목을 굵게 하고 "읽지 않음" 배지를 붙입니다(색만으로 구분하지 않음). */
function InboxList({ channel, empty }: { channel: NotificationChannel; empty: string }) {
  const navigate = useNavigate();
  const { me } = useSession();
  const list = useNotificationInbox(channel);
  const reportRead = useReportNotificationRead();
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const home = () => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start);

  const open = (item: NotificationInboxItem) => {
    if (!me) return;
    const target = targetOf(item, me.role);
    // 사건 알림의 열람은 사건 화면이 보고합니다. 그 밖의 알림은 도착 화면을 열 때 앱이 `READ`를 보고합니다(G-57).
    if (!isIncidentNotification(item) && !item.isRead) reportRead.mutate(item.id);
    navigate(
      target.path,
      target.notificationId ? { state: { notificationId: target.notificationId, ...(target.notificationType ? { notificationType: target.notificationType } : {}) } } : undefined,
    );
  };

  if (list.isPending) return <ListState state="loading" />;
  if (list.isError && !list.data) {
    return isForbidden(list.error) ? <ForbiddenNotice onHome={home} /> : <ListState state="error" onRetry={() => void list.refetch()} />;
  }
  if (items.length === 0) return <ListState state="empty" emptyMessage={empty} />;
  return (
    <>
      <Card title={`알림 ${items.length}건`} titleAs="h2">
        <ul className="flex flex-col">
          {items.map((item) => (
            <li key={item.id} className="border-b border-divider last:border-b-0">
              <button type="button" className="flex w-full flex-col gap-1 bg-transparent py-3 text-left text-fg-strong" onClick={() => open(item)}>
                <span className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2">
                    {item.isRead ? null : <Badge tone="information">읽지 않음</Badge>}
                    <strong className={item.isRead ? "font-normal" : undefined}>{item.title}</strong>
                  </span>
                  <Icon name="angle" className="cn-chevron" />
                </span>
                <span className="text-fg">{item.body}</span>
                <span className="text-meta text-fg-subtle">{formatKstDateTime(item.createdAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
      {list.hasNextPage ? (
        <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? "불러오는 중입니다" : "더 보기"}
        </Button>
      ) : null}
    </>
  );
}

/** CM-050 알림함(명세 05장, 03 F-NTF-04): 긴급·일반 탭, 최신순 목록(제목, 본문, 시각, 읽음 여부). 누르면 05장 12의 도착 화면으로 갑니다. */
export function NotificationInbox() {
  const navigate = useNavigate();
  const { me } = useSession();
  const [channel, setChannel] = useState<NotificationChannel>("EMERGENCY");
  return (
    <AppShell title="알림함" onBack={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)}>
      <Tabs<NotificationChannel>
        label="알림 종류"
        current={channel}
        onSelect={setChannel}
        items={TABS.map((tab) => ({ key: tab.key, label: tab.label, content: tab.key === channel ? <InboxList channel={tab.key} empty={tab.empty} /> : null }))}
      />
    </AppShell>
  );
}
