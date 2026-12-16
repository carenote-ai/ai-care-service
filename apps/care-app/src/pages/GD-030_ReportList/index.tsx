import { Button, Card, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useGuardianReportList } from "../../features/reports/guardianQueries.js";
import { GuardianReportRows } from "../../features/reports/GuardianReportRows.js";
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
          <GuardianReportRows items={items} />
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
