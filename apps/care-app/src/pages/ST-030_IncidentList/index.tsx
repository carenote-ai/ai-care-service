import { Alert, Button, Card, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { useNowMs } from "../../features/incident/useNowMs.js";
import { DEFAULT_FILTERS, activeFilterCount, type IncidentFilters } from "../../features/incidentList/filters.js";
import { INCIDENT_LIST_PAGE_SIZE, useIncidentList } from "../../features/incidentList/queries.js";
import { groupIncidents } from "../../features/incidentList/view.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { FilterPanel } from "./FilterPanel.js";
import { IncidentRow, type RowKind } from "./IncidentRow.js";

/**
 * ST-030 사건 목록(명세 05장, 03 F-INC-05). 위에서부터 진행 중(긴급 창과 같은 순서)·대응 중·지난 사건(최신순)입니다.
 * 20건씩 이어서 받고, 상태·종류·기간·대상자로 거릅니다. 배정되지 않은 대상자의 사건은 서버가 내주지 않습니다.
 */
export function IncidentList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const [filters, setFilters] = useState<IncidentFilters>(DEFAULT_FILTERS);
  const list = useIncidentList(filters);
  const dashboard = useRecipientDashboard();
  const nowMs = useNowMs(true);

  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const groups = useMemo(() => groupIncidents(items, nowMs), [items, nowMs]);
  const recipients = (dashboard.data ?? []).map((item) => ({ id: item.id, name: item.name }));
  const total = groups.active.length + groups.responding.length + groups.past.length;

  const sections: ReadonlyArray<{ kind: RowKind; title: string; rows: typeof groups.active }> = [
    { kind: "ACTIVE", title: "진행 중", rows: groups.active },
    { kind: "RESPONDING", title: "대응 중", rows: groups.responding },
    { kind: "PAST", title: "지난 사건", rows: groups.past },
  ];

  return (
    <AppShell title="사건 목록">
      <FilterPanel filters={filters} onChange={setFilters} recipients={recipients} />

      {list.isPending ? (
        <ListState state="loading" />
      ) : list.isError && !list.data ? (
        isForbidden(list.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void list.refetch()} />
        )
      ) : (
        <>
          {list.isError ? (
            <Alert tone="warning">
              최신 상태를 불러오지 못했습니다. 마지막으로 받은 목록을 보여 줍니다.
              <Button variant="secondary" size="small" onClick={() => void list.refetch()}>
                다시 시도
              </Button>
            </Alert>
          ) : null}
          {total === 0 ? (
            <ListState
              state="empty"
              emptyMessage={activeFilterCount(filters) > 0 ? "조건에 맞는 사건이 없습니다." : "사건이 없습니다."}
              emptyAction={
                activeFilterCount(filters) > 0 ? (
                  <Button variant="secondary" size="medium" onClick={() => setFilters(DEFAULT_FILTERS)}>
                    거르기 지우기
                  </Button>
                ) : undefined
              }
            />
          ) : (
            sections
              .filter((section) => section.rows.length > 0)
              .map((section) => (
                <Card key={section.kind} title={section.title} titleAs="h2">
                  <ul className="flex flex-col">
                    {section.rows.map((item) => (
                      <IncidentRow key={item.id} item={item} kind={section.kind} />
                    ))}
                  </ul>
                </Card>
              ))
          )}
          {list.hasNextPage ? (
            <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {list.isFetchingNextPage ? "불러오는 중입니다" : `${INCIDENT_LIST_PAGE_SIZE}건 더 보기`}
            </Button>
          ) : null}
        </>
      )}
    </AppShell>
  );
}
