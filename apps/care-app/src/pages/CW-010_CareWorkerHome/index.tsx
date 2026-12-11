import { Alert, Button, Card, ForbiddenNotice, Icon, ListState, StatusBadge } from "@ai-care/ui";
import { Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { isNativeShell } from "../../config/platform.js";
import { useHomeSummary, useRecipientDashboard } from "../../features/home/queries.js";
import { ROUTES } from "../../routes.js";

/** 카드 안의 목록 줄 링크: 밑줄 대신 줄 전체를 누르는 곳으로 두고 오른쪽에 화살표를 둡니다(앱 디자인 개편 3단계). */
const ROW_LINK = "flex items-center justify-between gap-3 py-2 font-bold text-fg-strong no-underline";

/** CW-010 생활지원사 홈. 사건 카드, 할 일 요약, 오늘 대상자 목록, 빠른 버튼, 보고서 질문 (명세 05장 6). */
export function CareWorkerHome() {
  const navigate = useNavigate();
  const dashboard = useRecipientDashboard();
  const summary = useHomeSummary();
  const items = dashboard.data ?? [];
  const activeIncidents = items.filter((item) => item.activeIncident !== null);

  return (
    <AppShell title="홈">
      {/* PC 브라우저에서는 권한 설정(CM-040)을 건너뛰므로 홈 위쪽에 안내를 둡니다(명세 CM-040). */}
      {isNativeShell() ? null : <Alert tone="info">긴급 알림은 앱에서만 받습니다.</Alert>}

      {activeIncidents.map((item) => (
        <Alert key={item.activeIncident!.id} tone="danger" title="진행 중 사건">
          <Link className="underline" to={ROUTES.incident(item.activeIncident!.id)}>
            {item.name} 님 낙상 의심, 지금 확인
          </Link>
        </Alert>
      ))}

      {summary.data && (summary.data.supplementRequests > 0 || summary.data.pendingExtractions > 0) ? (
        <Card title="할 일">
          <ul className="flex flex-col">
            {summary.data.supplementRequests > 0 ? (
              <li>
                <Link className={ROW_LINK} to={ROUTES.supplements}>
                  <span>보완 요청 {summary.data.supplementRequests}건</span>
                  <Icon name="angle" className="-rotate-90 text-fg-subtle" />
                </Link>
              </li>
            ) : null}
            {summary.data.pendingExtractions > 0 ? (
              <li>
                <Link className={ROW_LINK} to={ROUTES.extractions}>
                  <span>추출 확인 {summary.data.pendingExtractions}건</span>
                  <Icon name="angle" className="-rotate-90 text-fg-subtle" />
                </Link>
              </li>
            ) : null}
          </ul>
        </Card>
      ) : null}

      <Card title="오늘 대상자">
        {dashboard.isPending ? (
          <ListState state="loading" />
        ) : dashboard.isError && isForbidden(dashboard.error) ? (
          <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
        ) : dashboard.isError ? (
          <ListState state="error" onRetry={() => void dashboard.refetch()} />
        ) : items.length === 0 ? (
          <ListState state="empty" emptyMessage="배정된 대상자가 없습니다. 관리자에게 문의하세요." />
        ) : (
          <ul className="flex flex-col">
            {items.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 border-b border-divider py-3 last:border-b-0 last:pb-0">
                <div className="flex flex-col gap-1">
                  <span className="font-bold text-fg-strong">{item.name}</span>
                  <span className="text-meta text-fg-subtle">안부확인 {item.hasVisitLogToday ? "완료" : "미입력"}</span>
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge level={item.level} />
                  <Button
                    size="small"
                    variant="secondary"
                    onClick={() => navigate(`${ROUTES.newVisitLog}?recipientId=${item.id}`)}
                    aria-label={`${item.name} 안부확인 입력`}
                  >
                    입력
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3">
        <Button block onClick={() => navigate(ROUTES.newVisitLog)}>
          안부확인 입력
        </Button>
        <Button block variant="secondary" onClick={() => navigate(ROUTES.pdfUpload)}>
          PDF 올리기
        </Button>
      </div>

      <Card title="보고서에 질문">
        <Link className={ROW_LINK} to={ROUTES.reportChat}>
          <span>질문하기</span>
          <Icon name="angle" className="-rotate-90 text-fg-subtle" />
        </Link>
      </Card>
    </AppShell>
  );
}
