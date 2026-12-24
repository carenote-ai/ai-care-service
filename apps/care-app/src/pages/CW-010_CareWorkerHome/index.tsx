import { Alert, Button, Card, ForbiddenNotice, ListState, PersonRow, StatTile, StatusBadge } from "@ai-care/ui";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AlertSettingsBanner } from "../../components/AlertSettingsBanner.js";
import { AppShell } from "../../components/AppShell.js";
import { HomeIncidentCards } from "../../features/home/HomeIncidentCards.js";
import { PreparingRecipients } from "../../features/home/PreparingRecipients.js";
import { useHomeSummary, usePendingExtractionDocument, useRecipientDashboard } from "../../features/home/queries.js";
import { ROUTES } from "../../routes.js";

/** 카드 안의 목록 줄 링크: 밑줄 대신 줄 전체를 누르는 곳으로 두고 오른쪽에 화살표를 둡니다(앱 디자인 개편 3단계). */

/** 안부확인을 저장하고(`CW-020`) 홈으로 올 때 싣는 안내(명세 05장 흐름 3). */
export interface HomeLocationState {
  visitLogSaved?: string;
}

/** CW-010 생활지원사 홈. 사건 카드, 할 일 요약(숫자 타일), 오늘 대상자 목록, 빠른 버튼 (명세 05장 6). 보고서 질문은 떠 있는 "질문" 버튼 하나로 엽니다. */
export function CareWorkerHome() {
  const navigate = useNavigate();
  const visitLogSaved = (useLocation().state as HomeLocationState | null)?.visitLogSaved;
  const dashboard = useRecipientDashboard();
  const summary = useHomeSummary();
  const items = dashboard.data ?? [];
  const doneCount = items.filter((item) => item.hasVisitLogToday).length;
  // "추출 확인"은 1건이면 그 문서의 `CW-031`로, 2건 이상(또는 문서를 아직 못 찾음)이면 `CW-040` 위쪽 "확인 필요"로 갑니다(#1162).
  const pendingExtractions = summary.data?.pendingExtractions ?? 0;
  const pendingDocument = usePendingExtractionDocument({ enabled: pendingExtractions === 1 });
  const extractionTarget = pendingExtractions === 1 && pendingDocument.data ? ROUTES.extraction(pendingDocument.data) : ROUTES.visitLogs;

  return (
    <AppShell title="홈">
      {visitLogSaved ? <Alert tone="success">{visitLogSaved}</Alert> : null}
      <AlertSettingsBanner />

      <HomeIncidentCards />

      {summary.data && (summary.data.supplementRequests > 0 || summary.data.pendingExtractions > 0) ? (
        <section className="grid grid-cols-2 gap-3" aria-label="할 일">
          {summary.data.supplementRequests > 0 ? (
            <StatTile as={Link} to={ROUTES.supplements} label="보완 요청" count={summary.data.supplementRequests} />
          ) : null}
          {summary.data.pendingExtractions > 0 ? (
            <StatTile as={Link} to={extractionTarget} label="추출 확인" count={summary.data.pendingExtractions} />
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
                  name={
                    // 이름 밑줄은 뺐습니다(12/22 사용자 지적: 대시보드 카드·목록 줄 이름과 달라 어수선함)
                    <Link className="cn-name-link" to={ROUTES.recipient(item.id)}>
                      {item.name}
                    </Link>
                  }
                  badge={<StatusBadge level={item.level} />}
                  sub={item.hasVisitLogToday ? "오늘 안부확인을 마쳤습니다" : "오늘 안부확인이 아직 없습니다"}
                  action={
                    // 완료 여부는 아래 글 줄로 보입니다(명세 CW-010 4번). "완료" 칩은 글 줄·회색 버튼과 겹쳐 뺐습니다(12/22).
                    item.hasVisitLogToday ? (
                      // 마친 대상자도 "입력"은 남깁니다(명세 CW-010 4번). 눈에 덜 띄게 회색으로 낮춥니다.
                      <Button size="small" variant="tertiary" onClick={openForm} aria-label={label}>
                        입력
                      </Button>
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

      <PreparingRecipients />

      <div className="grid grid-cols-2 gap-3">
        <Button block variant="tertiary" onClick={() => navigate(ROUTES.pdfUpload)}>
          PDF 업로드
        </Button>
        <Button block onClick={() => navigate(ROUTES.newVisitLog)}>
          안부확인 입력
        </Button>
      </div>

    </AppShell>
  );
}
