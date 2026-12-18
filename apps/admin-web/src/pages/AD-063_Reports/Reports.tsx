import type { DocumentStatus, ReportListItem, VisitLogListItem, VisitLogListRecord } from "@ai-care/contracts";
import { Alert, Badge, Button, Card } from "@ai-care/ui";
import { useCallback, useState } from "react";
import { PagedTable } from "../../features/incidents/PagedTable.js";
import { usePagedList } from "../../features/incidents/usePagedList.js";
import { REPORT_DELIVERY_LABEL, REPORT_REVIEW_LABEL, REPORT_TYPE_LABEL, VISIT_LOG_STATUS_LABEL, visitLogValue } from "../../features/reports/labels.js";
import { useServices } from "../../session/SessionProvider.js";
import { dateOnlyText, reportDateText } from "./format.js";
import { ReportDetailModal } from "./ReportDetailModal.js";
import { MASKED_TEXT, VisitLogDetailModal } from "./VisitLogDetailModal.js";

const REPORT_COLUMNS = ["대상자", "날짜", "종류", "상태", "전달 결과", "내용"] as const;
const VISIT_LOG_COLUMNS = ["대상자", "방문일", "제공 형태", "상태", "요약", "메모 원문", "내용"] as const;

/** 목록의 한 줄. 문서 줄(`DOCUMENT`)은 `visitLogId`가 없어 문서 ID로 구분합니다. */
type VisitLogRow = VisitLogListItem & { id: string };

const DOCUMENT_STATUS_LABEL: Record<DocumentStatus, string> = { UPLOADED: "문서 읽는 중", EXTRACTING: "문서 읽는 중", EXTRACTED: "문서 읽음", FAILED: "문서 추출 실패" };

/**
 * `AD-063` 보고서·안부확인 조회 (명세 05장 9, 04 F-RPT-04·F-VLOG-08, 1장 3, 부록 B 16번·112번, 이슈 #155).
 * - 보고서 표(대상자, 날짜, 종류, 상태, 전달 결과)와 안부확인 표를 읽기만 합니다. 수정·승인 버튼은 없습니다(관리자 승인 경로 없음).
 * - 민감 항목(건강 상세, 감지 근거, 메모 원문)은 서버가 관리자 응답에서 이미 뺍니다. 화면은 "가려짐"으로 보이고, "펼치기"는 사유 입력을 거칩니다.
 *   펼친 기록과 사유는 서버가 감사 로그에 남깁니다(#154). 열람 범위 자체는 보안 확인 전입니다(부록 B 16번).
 */
export function Reports() {
  const { api } = useServices();
  const fetchReports = useCallback((cursor: string | null) => api.listAdminReports(cursor), [api]);
  const reports = usePagedList<ReportListItem>(fetchReports);
  const fetchVisitLogs = useCallback(
    async (cursor: string | null) => {
      const page = await api.listAdminVisitLogs(cursor);
      return { nextCursor: page.nextCursor, items: page.items.map((item): VisitLogRow => ({ ...item, id: item.kind === "RECORD" ? item.visitLogId : `document:${item.documentId}` })) };
    },
    [api],
  );
  const visitLogs = usePagedList<VisitLogRow>(fetchVisitLogs);
  const [openedReport, setOpenedReport] = useState<ReportListItem | null>(null);
  const [openedRecord, setOpenedRecord] = useState<VisitLogListRecord | null>(null);

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">보고서·안부확인 조회</h1>
      <Alert tone="info">읽기 전용입니다. 건강 상세·감지 근거·메모 원문은 가려져 있고, 펼치려면 사유를 적어야 합니다. 열람과 펼치기는 감사 로그에 남습니다.</Alert>

      <Card
        title="보고서"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void reports.reload()} disabled={reports.list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        <PagedTable
          list={reports.list}
          caption="보고서"
          columns={REPORT_COLUMNS}
          emptyMessage="보고서가 없습니다."
          errorMessage="보고서 목록을 불러오지 못했습니다."
          onReload={() => void reports.reload()}
          onMore={() => void reports.loadMore()}
          renderRow={(report) => (
            <tr key={report.id} className="border-b border-divider">
              <th scope="row" className="py-2 pr-4 font-bold">
                <span className="flex flex-wrap items-center gap-2">
                  {report.recipient.name}
                  {report.isTest ? <Badge tone="gray">테스트</Badge> : null}
                </span>
              </th>
              <td className="py-2 pr-4">{reportDateText(report)}</td>
              <td className="py-2 pr-4">{REPORT_TYPE_LABEL[report.type]}</td>
              <td className="py-2 pr-4">{REPORT_REVIEW_LABEL[report.status]}</td>
              <td className="py-2 pr-4">{REPORT_DELIVERY_LABEL[report.status]}</td>
              <td className="py-2">
                <Button variant="secondary" size="small" onClick={() => setOpenedReport(report)} aria-label={`${report.recipient.name} ${reportDateText(report)} ${REPORT_TYPE_LABEL[report.type]} 보기`}>
                  보기
                </Button>
              </td>
            </tr>
          )}
        />
      </Card>

      <Card
        title="안부확인"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void visitLogs.reload()} disabled={visitLogs.list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        <PagedTable
          list={visitLogs.list}
          caption="안부확인"
          columns={VISIT_LOG_COLUMNS}
          emptyMessage="안부확인 기록이 없습니다."
          errorMessage="안부확인 목록을 불러오지 못했습니다."
          onReload={() => void visitLogs.reload()}
          onMore={() => void visitLogs.loadMore()}
          renderRow={(row) =>
            row.kind === "RECORD" ? (
              <tr key={row.id} className="border-b border-divider">
                <th scope="row" className="py-2 pr-4 font-bold">
                  {row.recipient.name}
                </th>
                <td className="py-2 pr-4">{dateOnlyText(row.visitDate)}</td>
                <td className="py-2 pr-4">{visitLogValue("serviceType", row.serviceType)}</td>
                <td className="py-2 pr-4">{VISIT_LOG_STATUS_LABEL[row.status]}</td>
                <td className="py-2 pr-4">
                  {`건강 ${visitLogValue("health", row.summary.health)} · 식사 ${visitLogValue("mealStatus", row.summary.mealStatus)} · 복약 ${visitLogValue("medication", row.summary.medication)} · 정서 ${visitLogValue("emotion", row.summary.emotion)}`}
                </td>
                <td className="py-2 pr-4 text-fg-subtle">{MASKED_TEXT}</td>
                <td className="py-2">
                  <Button variant="secondary" size="small" onClick={() => setOpenedRecord(row)} aria-label={`${row.recipient.name} ${dateOnlyText(row.visitDate)} 안부확인 보기`}>
                    보기
                  </Button>
                </td>
              </tr>
            ) : (
              <tr key={row.id} className="border-b border-divider">
                <th scope="row" className="py-2 pr-4 font-bold">
                  {row.recipient.name}
                </th>
                <td className="py-2 pr-4">-</td>
                <td className="py-2 pr-4">문서</td>
                <td className="py-2 pr-4">{DOCUMENT_STATUS_LABEL[row.status]}</td>
                <td className="py-2 pr-4">-</td>
                <td className="py-2 pr-4">-</td>
                <td className="py-2">-</td>
              </tr>
            )
          }
        />
      </Card>

      {/* 창은 열려 있을 때만 그리고 줄 ID를 key로 줍니다. 닫으면 받은 상세와 펼친 값이 함께 사라지고, 다른 줄을 열 때 지난 내용이 그려지지 않습니다. */}
      {openedReport ? <ReportDetailModal key={openedReport.id} report={openedReport} onClose={() => setOpenedReport(null)} /> : null}
      {openedRecord ? <VisitLogDetailModal key={openedRecord.visitLogId} record={openedRecord} onClose={() => setOpenedRecord(null)} /> : null}
    </>
  );
}
