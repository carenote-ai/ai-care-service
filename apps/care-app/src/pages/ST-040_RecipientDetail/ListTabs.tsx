import { Badge, Button, ListCard, ListGroup, ListRow, ListState, formatKstDate } from "@ai-care/ui";
import { Link, useNavigate } from "react-router-dom";
import { useNowMs } from "../../features/incident/useNowMs.js";
import { useRecipientIncidents, useRecipientReports, useRecipientVisitLogs } from "../../features/recipient/queries.js";
import { REPORT_STATUS_LABEL, REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { itemKey } from "../../features/visitLogList/view.js";
import { ROUTES } from "../../routes.js";
import { VisitLogRow } from "../CW-040_VisitLogList/VisitLogRow.js";
import { IncidentRow } from "../ST-030_IncidentList/IncidentRow.js";

type Loadable = { isPending: boolean; isError: boolean; data: { items: unknown[] } | undefined; refetch: () => unknown };

/** 제목 옆 건수. 다음 쪽이 있으면 전체 수를 모르므로 보이지 않습니다. */
const countOf = (data: { items: unknown[]; nextCursor?: string | null }) => (data.nextCursor ? undefined : data.items.length);

/** 목록 탭의 불러오는 중·실패·없음. 항목이 있으면 `null`입니다. */
function stateOf(query: Loadable, emptyMessage: string) {
  if (query.isPending) return <ListState state="loading" />;
  if (!query.data) return <ListState state="error" onRetry={() => void query.refetch()} />;
  if (query.data.items.length === 0) return <ListState state="empty" emptyMessage={emptyMessage} />;
  return null;
}

export function VisitLogTab({ recipientId, canEnter }: { recipientId: string; canEnter: boolean }) {
  const navigate = useNavigate();
  const logs = useRecipientVisitLogs(recipientId);
  return (
    <>
      {canEnter ? <Button onClick={() => navigate(`${ROUTES.newVisitLog}?recipientId=${recipientId}`)}>입력</Button> : null}
      {stateOf(logs, "안부확인 기록이 없습니다.") ?? (
        <ListGroup title="기록" count={countOf(logs.data!)}>
          <ListCard label="안부확인 기록">
            {logs.data!.items.map((item) => (
              <li key={itemKey(item)}>
                <VisitLogRow item={item} />
              </li>
            ))}
          </ListCard>
        </ListGroup>
      )}
    </>
  );
}

export function IncidentTab({ recipientId }: { recipientId: string }) {
  const incidents = useRecipientIncidents(recipientId);
  const nowMs = useNowMs();
  return (
    stateOf(incidents, "사건이 없습니다.") ?? (
      <ListGroup title="사건" count={countOf(incidents.data!)}>
        <ListCard label="사건">
          {incidents.data!.items.map((item) => (
            <li key={item.id}>
              <IncidentRow item={item} kind="PAST" nowMs={nowMs} />
            </li>
          ))}
        </ListCard>
      </ListGroup>
    )
  );
}

export function ReportTab({ recipientId, canList }: { recipientId: string; canList: boolean }) {
  const reports = useRecipientReports(recipientId, canList);
  // 생활지원사가 열 수 있는 보고서 목록 API가 아직 없습니다.
  if (!canList) return <ListState state="empty" emptyMessage="보고서 목록은 아직 볼 수 없습니다." />;
  return (
    stateOf(reports, "보고서가 없습니다.") ?? (
      <ListGroup title="보고서" count={countOf(reports.data!)}>
        <ListCard label="보고서">
          {reports.data!.items.map((item) => (
            <li key={item.id}>
              <ListRow
                as={Link}
                to={item.status === "PENDING_REVIEW" ? ROUTES.socialWorkerReport(item.id) : ROUTES.report(item.id, 1)}
                name={formatKstDate(item.reportDate ?? item.createdAt)}
                chips={<Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>}
                result={REPORT_STATUS_LABEL[item.status]}
              />
            </li>
          ))}
        </ListCard>
      </ListGroup>
    )
  );
}
