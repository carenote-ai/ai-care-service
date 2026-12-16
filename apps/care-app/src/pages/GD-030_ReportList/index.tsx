import { Badge, Button, Card, ForbiddenNotice, Icon, ListState, formatKstDate } from "@ai-care/ui";
import { Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useGuardianReportList } from "../../features/reports/guardianQueries.js";
import { REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { ROUTES } from "../../routes.js";

/** GD-030 보고서 목록(명세 05장, 04 F-RPT-09): 전달받은 보고서를 날짜순으로. 누르면 `GD-031`. */
export function GuardianReportList() {
  const navigate = useNavigate();
  const list = useGuardianReportList();
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <AppShell title="보고서">
      {list.isPending ? (
        <ListState state="loading" />
      ) : list.isError && isForbidden(list.error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.guardianHome)} />
      ) : list.isError && !list.data ? (
        <ListState state="error" onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        <ListState state="empty" emptyMessage="아직 전달받은 보고서가 없습니다." />
      ) : (
        <Card>
          <ul className="flex flex-col">
            {items.map((item) => (
              <li key={item.id} className="border-b border-divider last:border-b-0">
                <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.guardianReportView(item.id)}>
                  <span className="flex items-center justify-between gap-3">
                    <strong>
                      {item.isTest ? "[테스트] " : ""}
                      {formatKstDate(item.date)}
                    </strong>
                    <Icon name="angle" className="cn-chevron" />
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>
                    {item.isNew ? <Badge tone="information">새 글</Badge> : null}
                    <span className="text-meta text-fg-subtle">{item.recipient.name}</span>
                  </span>
                  <span>{item.summaryLine}</span>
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
