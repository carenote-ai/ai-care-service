import { Alert, Button, ForbiddenNotice, ListCard, ListGroup, ListState, MoreButton } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { DEFAULT_FILTERS, activeFilterCount, type VisitLogFilters } from "../../features/visitLogList/filters.js";
import { VISIT_LOG_LIST_PAGE_SIZE, useRecipientOptions, useVisitLogList } from "../../features/visitLogList/queries.js";
import { groupByDay, groupVisitLogs, itemKey } from "../../features/visitLogList/view.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { FilterPanel } from "./FilterPanel.js";
import { VisitLogRow, VisitLogTodoRow } from "./VisitLogRow.js";

/**
 * CW-040 안부확인 목록(명세 05장, 04 F-VLOG-08). 위쪽 "확인 필요"(확인 전 기록, 읽는 중·추출 실패 문서) 아래에 날짜순 기록을 둡니다.
 * 20건씩 이어서 받고, 상태·입력 경로·기간·대상자로 거릅니다. 배정되지 않은 대상자의 기록은 서버가 내주지 않습니다.
 * 취소한 기록은 상태에서 "취소됨"을 고를 때만 보입니다.
 */
export function VisitLogList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const [filters, setFilters] = useState<VisitLogFilters>(DEFAULT_FILTERS);
  const list = useVisitLogList(filters);
  const options = useRecipientOptions();

  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const groups = useMemo(() => groupVisitLogs(items), [items]);
  const days = useMemo(() => groupByDay(groups.rest, new Date()), [groups.rest]);
  const recipients = (options.data ?? []).map((item) => ({ id: item.id, name: item.name }));
  const isFiltered = activeFilterCount(filters) > 0;

  return (
    <AppShell title="안부확인">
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
          {items.length === 0 ? (
            <ListState
              state="empty"
              emptyMessage={
                <>
                  <strong>{isFiltered ? "조건에 맞는 기록이 없습니다" : "안부확인 기록이 없습니다"}</strong>
                  <br />
                  {isFiltered ? "필터를 바꿔 보세요." : "입력하거나 PDF를 올리면 여기에 모입니다."}
                </>
              }
              emptyAction={
                isFiltered ? (
                  <Button variant="secondary" size="medium" onClick={() => setFilters(DEFAULT_FILTERS)}>
                    거르기 지우기
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              {groups.attention.length > 0 ? (
                <ListGroup title="확인 필요" count={groups.attention.length}>
                  <ListCard label="확인 필요">
                    {groups.attention.map((item) => (
                      <li key={itemKey(item)}>
                        <VisitLogTodoRow item={item} />
                      </li>
                    ))}
                  </ListCard>
                </ListGroup>
              ) : null}
              {days.map((day) => (
                <ListGroup key={day.day} title={day.label}>
                  <ListCard label={`안부확인 기록 ${day.label}`}>
                    {day.items.map((item) => (
                      <li key={itemKey(item)}>
                        <VisitLogRow item={item} />
                      </li>
                    ))}
                  </ListCard>
                </ListGroup>
              ))}
            </>
          )}
          {list.hasNextPage ? (
            <MoreButton disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {list.isFetchingNextPage ? "불러오는 중입니다" : `${VISIT_LOG_LIST_PAGE_SIZE}건 더 보기`}
            </MoreButton>
          ) : null}
        </>
      )}
    </AppShell>
  );
}
