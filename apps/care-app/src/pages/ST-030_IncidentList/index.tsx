import { Alert, Button, ForbiddenNotice, ListCard, ListGroup, ListState, MoreButton } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useCountdownRatios } from "../../features/emergency/countdown.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { useNowMs } from "../../features/incident/useNowMs.js";
import { DEFAULT_FILTERS, activeFilterCount, filtersFromSearch, type IncidentFilters } from "../../features/incidentList/filters.js";
import { INCIDENT_LIST_PAGE_SIZE, useIncidentList } from "../../features/incidentList/queries.js";
import { groupByDay, groupIncidents } from "../../features/incidentList/view.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { FilterPanel } from "./FilterPanel.js";
import { IncidentRow, type RowKind } from "./IncidentRow.js";

/**
 * ST-030 사건 목록(명세 05장, 03 F-INC-05). 위에서부터 진행 중(긴급 창과 같은 순서)·대응 중, 그 아래에 지난 사건을 날짜별로 묶어 최신순으로 둡니다.
 * 20건씩 이어서 받고, 상태·종류·기간·대상자로 거릅니다. 배정되지 않은 대상자의 사건은 서버가 내주지 않습니다.
 */
export function IncidentList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const [searchParams] = useSearchParams();
  // 처음 거르기는 주소에서 읽습니다(대시보드 요약 줄에서 열 때, #161). 그 뒤 바꾼 거르기는 주소에 다시 쓰지 않습니다.
  const [filters, setFilters] = useState<IncidentFilters>(() => filtersFromSearch(searchParams));
  const list = useIncidentList(filters);
  const dashboard = useRecipientDashboard();
  const nowMs = useNowMs(true);

  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const groups = useMemo(() => groupIncidents(items, nowMs), [items, nowMs]);
  const recipients = (dashboard.data ?? []).map((item) => ({ id: item.id, name: item.name }));
  const total = groups.active.length + groups.responding.length + groups.past.length;

  const days = useMemo(() => groupByDay(groups.past, nowMs), [groups.past, nowMs]);
  const dues = groups.active.flatMap((item) => {
    const due = item.chain?.dueAt ? Date.parse(item.chain.dueAt) : NaN;
    return Number.isNaN(due) ? [] : [{ key: item.id, dueMs: due }];
  });
  const ratios = useCountdownRatios(dues, nowMs);
  const now: ReadonlyArray<{ kind: RowKind; title: string; rows: typeof groups.active }> = [
    { kind: "ACTIVE", title: "진행 중", rows: groups.active },
    { kind: "RESPONDING", title: "대응 중", rows: groups.responding },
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
            <>
              {now
                .filter((section) => section.rows.length > 0)
                .map((section) => (
                  <ListGroup key={section.kind} title={section.title} count={section.rows.length}>
                    {section.rows.map((item) => (
                      <IncidentRow key={item.id} item={item} kind={section.kind} nowMs={nowMs} ratio={ratios.get(item.id)} />
                    ))}
                  </ListGroup>
                ))}
              {days.map((day) => (
                <ListGroup key={day.day} title={day.label}>
                  <ListCard label={`지난 사건 ${day.label}`}>
                    {day.items.map((item) => (
                      <li key={item.id}>
                        <IncidentRow item={item} kind="PAST" nowMs={nowMs} />
                      </li>
                    ))}
                  </ListCard>
                </ListGroup>
              ))}
            </>
          )}
          {list.hasNextPage ? (
            <MoreButton disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {list.isFetchingNextPage ? "불러오는 중입니다" : `${INCIDENT_LIST_PAGE_SIZE}건 더 보기`}
            </MoreButton>
          ) : null}
        </>
      )}
    </AppShell>
  );
}
