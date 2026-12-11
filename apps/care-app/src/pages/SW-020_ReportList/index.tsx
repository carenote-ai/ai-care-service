import { Alert, Badge, Button, Card, ForbiddenNotice, Icon, ListState, formatKstDate } from "@ai-care/ui";
import { useMemo } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { isForbidden, type ReportListItem } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { useReportList } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

/** 승인한 뒤 목록으로 돌아올 때 `SW-030`이 실어 보내는 안내 */
export interface ReportListLocationState {
  approved?: boolean;
}

function ReportRow({ item }: { item: ReportListItem }) {
  return (
    <li className="border-b border-divider last:border-b-0">
      <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.socialWorkerReport(item.id)}>
        <span className="flex items-center justify-between gap-3">
          <strong>{item.recipient.name}</strong>
          <Icon name="angle" className="-rotate-90 text-fg-subtle" />
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone="gray">
            {REPORT_TYPE_LABEL[item.type]}
          </Badge>
          {item.hasAnomaly ? <Badge tone="danger">이상 소견</Badge> : null}
          {item.isAiGenerationFailed ? <Badge tone="danger">AI 생성 실패</Badge> : null}
          {item.isInputChanged ? <Badge tone="warning">입력이 바뀜</Badge> : null}
          {item.isTest ? <Badge tone="gray">테스트</Badge> : null}
        </span>
        <span className="text-meta text-fg-subtle">{item.reportDate ? formatKstDate(item.reportDate) : formatKstDate(item.createdAt)}</span>
      </Link>
    </li>
  );
}

/**
 * SW-020 보고서 목록(명세 05장, 04 F-RPT-04). 중간발표 범위는 "검토 대기" 목록 하나입니다(탭·필터·일괄 승인은 뒤에).
 * 이상 소견 건이 위로 오는 순서는 서버가 정해 주고, 화면은 받은 순서를 그대로 보입니다.
 */
export function ReportList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const location = useLocation();
  const approved = (location.state as ReportListLocationState | null)?.approved === true;
  const list = useReportList();
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);

  return (
    <AppShell title="보고서">
      {approved ? <Alert tone="success">승인했습니다.</Alert> : null}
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
            <ListState state="empty" emptyMessage="검토할 보고서가 없습니다." />
          ) : (
            <Card title={`검토 대기 ${items.length}건`} titleAs="h2">
              <ul className="flex flex-col">
                {items.map((item) => (
                  <ReportRow key={item.id} item={item} />
                ))}
              </ul>
            </Card>
          )}
          {list.hasNextPage ? (
            <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {list.isFetchingNextPage ? "불러오는 중입니다" : "더 보기"}
            </Button>
          ) : null}
        </>
      )}
    </AppShell>
  );
}
