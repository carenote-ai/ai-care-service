import { Alert, Button, Card, DoneChip, ForbiddenNotice, Icon, ListState, PersonRow, StatTile, StatusBadge } from "@ai-care/ui";
import { Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { isNativeShell } from "../../config/platform.js";
import { useHomeSummary, useRecipientDashboard } from "../../features/home/queries.js";
import { ROUTES } from "../../routes.js";

/** 카드 안의 목록 줄 링크: 밑줄 대신 줄 전체를 누르는 곳으로 두고 오른쪽에 화살표를 둡니다(앱 디자인 개편 3단계). */
const ROW_LINK = "flex items-center justify-between gap-3 py-2 font-bold text-fg-strong no-underline";

/** CW-010 생활지원사 홈. 사건 카드, 할 일 요약(숫자 타일), 오늘 대상자 목록, 빠른 버튼, 보고서 질문 (명세 05장 6). */
export function CareWorkerHome() {
  const navigate = useNavigate();
  const dashboard = useRecipientDashboard();
  const summary = useHomeSummary();
  const items = dashboard.data ?? [];
  const activeIncidents = items.filter((item) => item.activeIncident !== null);
  const doneCount = items.filter((item) => item.hasVisitLogToday).length;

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
        <section className="grid grid-cols-2 gap-3" aria-label="할 일">
          {summary.data.supplementRequests > 0 ? (
            <StatTile as={Link} to={ROUTES.supplements} label="보완 요청" count={summary.data.supplementRequests} />
          ) : null}
          {summary.data.pendingExtractions > 0 ? (
            <StatTile as={Link} to={ROUTES.extractions} label="추출 확인" count={summary.data.pendingExtractions} />
          ) : null}
        </section>
      ) : null}

      <Card title="오늘 대상자" aside={items.length > 0 ? `안부확인 ${doneCount}/${items.length}` : undefined}>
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
            {items.map((item) => {
              const openForm = () => navigate(`${ROUTES.newVisitLog}?recipientId=${item.id}`);
              const label = `${item.name} 안부확인 입력`;
              return (
                <PersonRow
                  key={item.id}
                  name={item.name}
                  badge={<StatusBadge level={item.level} />}
                  sub={item.hasVisitLogToday ? "오늘 안부확인을 마쳤습니다" : "오늘 안부확인이 아직 없습니다"}
                  action={
                    item.hasVisitLogToday ? (
                      <>
                        <DoneChip />
                        {/* 마친 대상자도 "입력"은 남깁니다(명세 CW-010 4번). 눈에 덜 띄게 낮춥니다. */}
                        <Button size="small" variant="tertiary" onClick={openForm} aria-label={label}>
                          입력
                        </Button>
                      </>
                    ) : (
                      <Button size="small" onClick={openForm} aria-label={label}>
                        입력
                      </Button>
                    )
                  }
                />
              );
            })}
          </ul>
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3">
        <Button block onClick={() => navigate(ROUTES.newVisitLog)}>
          안부확인 입력
        </Button>
        <Button block variant="secondary" onClick={() => navigate(ROUTES.pdfUpload)}>
          PDF 업로드
        </Button>
      </div>

      <Card title="보고서에 질문">
        <Link className={ROW_LINK} to={ROUTES.reportChat}>
          <span>질문하기</span>
          <Icon name="angle" className="cn-chevron" />
        </Link>
      </Card>
    </AppShell>
  );
}
