import { Button, Card, FilterBar, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useGuardianRecipients } from "../../features/home/queries.js";
import { useGuardianReportList } from "../../features/reports/guardianQueries.js";
import { GuardianReportRows } from "../../features/reports/GuardianReportRows.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";
import { roleHome } from "../../session/destination.js";
import type { GuardianReportListItem } from "@ai-care/contracts";

/** 날짜 최신순 목록을 달(`YYYY-MM`)별로 묶습니다. */
function byMonth(items: readonly GuardianReportListItem[]): [string, GuardianReportListItem[]][] {
  const months = new Map<string, GuardianReportListItem[]>();
  for (const item of items) {
    const key = item.date.slice(0, 7);
    months.set(key, [...(months.get(key) ?? []), item]);
  }
  return [...months];
}

const monthLabel = (month: string) => `${month.slice(0, 4)}년 ${Number(month.slice(5))}월`;

/** GD-030 보고서 목록(명세 05장, 04 F-RPT-09): 전달받은 보고서를 날짜순으로 달별로 묶습니다. 누르면 `GD-031`. */
export function GuardianReportList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const list = useGuardianReportList();
  const loaded = list.data?.pages.flatMap((page) => page.items) ?? [];
  const elders = useGuardianRecipients().data ?? [];
  const [elderId, setElderId] = useState<string | null>(null);
  // 목록 API에 어르신 조건이 없어 받은 항목을 화면에서 거릅니다. 나머지는 "더 보기"로 받습니다.
  const items = elderId ? loaded.filter((item) => item.recipient.id === elderId) : loaded;

  return (
    <AppShell title="보고서">
      {elders.length > 1 ? (
        <FilterBar
          filters={[{ name: "어르신", value: elderId, options: elders.map((e) => ({ value: e.id, label: `${e.name} 님` })) }]}
          onChange={(_name, value) => setElderId(value)}
        />
      ) : null}
      {list.isPending ? (
        <ListState state="loading" />
      ) : list.isError && isForbidden(list.error) ? (
        <ForbiddenNotice onHome={() => navigate(roleHome(me?.role))} />
      ) : list.isError && !list.data ? (
        <ListState state="error" onRetry={() => void list.refetch()} />
      ) : loaded.length === 0 ? (
        <ListState state="empty" emptyMessage="아직 전달받은 보고서가 없습니다." />
      ) : items.length === 0 ? (
        <ListState
          state="empty"
          // 화면에서만 거르므로 안 받은 쪽이 남아 있으면 없다고 단정하지 않습니다.
          emptyMessage={list.hasNextPage ? "불러온 보고서 중에는 없습니다. 더 보기를 눌러 주세요." : "선택한 어르신의 보고서가 없습니다."}
        />
      ) : (
        byMonth(items).map(([month, rows]) => (
          <Card key={month} title={monthLabel(month)} titleAs="h2">
            <GuardianReportRows items={rows} />
          </Card>
        ))
      )}
      {list.hasNextPage ? (
        <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? "불러오는 중입니다" : "더 보기"}
        </Button>
      ) : null}
    </AppShell>
  );
}
