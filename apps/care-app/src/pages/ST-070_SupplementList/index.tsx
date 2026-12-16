import { Alert, Badge, Button, Card, ForbiddenNotice, Icon, ListState, formatKstDate, formatKstDateTime } from "@ai-care/ui";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { useSupplementList } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

/** 보완 완료 뒤 목록으로 돌아올 때 `ST-071`이 실어 보내는 안내 */
export interface SupplementListLocationState {
  done?: boolean;
}

/** ST-070 보완 요청 목록(명세 05장, 04 F-RPT-06): 반려되어 보완을 기다리는 보고서. 누르면 `ST-071`. */
export function SupplementList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const done = (useLocation().state as SupplementListLocationState | null)?.done === true;
  const list = useSupplementList();
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <AppShell title="보완 요청" onBack={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)}>
      {done ? <Alert tone="success">보고서를 다시 만들고 있습니다.</Alert> : null}
      {list.isPending ? (
        <ListState state="loading" />
      ) : list.isError && !list.data ? (
        isForbidden(list.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void list.refetch()} />
        )
      ) : items.length === 0 ? (
        <ListState state="empty" emptyMessage="보완을 요청한 보고서가 없습니다." />
      ) : (
        <Card title={`보완 요청 ${items.length}건`} titleAs="h2">
          <ul className="flex flex-col">
            {items.map((item) => (
              <li key={item.id} className="border-b border-divider last:border-b-0">
                <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.supplement(item.id)}>
                  <span className="flex items-center justify-between gap-3">
                    <strong>{item.recipient.name}</strong>
                    <Icon name="angle" className="cn-chevron" />
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>
                    {item.status === "GENERATING" ? <Badge tone="information">다시 생성 중</Badge> : <Badge tone="warning">보완 필요</Badge>}
                    {item.rejection?.missingItemCount != null ? <Badge tone="gray">누락 항목 {item.rejection.missingItemCount}개</Badge> : null}
                  </span>
                  <span className="text-meta text-fg-subtle">
                    {formatKstDate(item.reportDate ?? item.createdAt)}
                    {item.rejection ? ` · 반려 ${formatKstDateTime(item.rejection.rejectedAt)}` : ""}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {list.hasNextPage ? (
        <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? "불러오는 중입니다" : "더 보기"}
        </Button>
      ) : null}
    </AppShell>
  );
}
