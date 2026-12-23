import { ActionBar, Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, Icon, ListState, Tabs, formatKstDate, formatKstDateTime } from "@ai-care/ui";
import type { DailyReportContent, IncidentReportContent, ReportPreviewAudience } from "@ai-care/contracts";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ApiError, isInaccessible, type ReportDetail } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { OutcomeCard } from "../../features/incident/OutcomeCard.js";
import { useIncidentDetail } from "../../features/incident/queries.js";
import { EditorContext, type Editor } from "../../features/reports/Editing.js";
import { Evidence } from "../../features/reports/Evidence.js";
import { DailyBody, IncidentBody } from "../../features/reports/ReportBody.js";
import { RejectionNotice } from "../../features/reports/RejectionNotice.js";
import { REPORT_OUTCOME_LABEL, REPORT_STATUS_LABEL, REPORT_TYPE_LABEL, anomalyReasonLines } from "../../features/reports/labels.js";
import { useApproveReport, useEditReport, useRegenerateReport, useReport, useReportPreview } from "../../features/reports/queries.js";
import { useIsWide } from "../../features/reports/useIsWide.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import type { ReportListLocationState } from "../SW-020_ReportList/index.js";
import { ReportRejection } from "../SW-032_ReportRejection/index.js";
import { AUDIENCE_LABEL, ReportPreview, recipientsText } from "../SW-034_ReportPreview/index.js";

/** "입력이 바뀜" 안내(명세 05장 `SW-030`, F-VLOG-02 8번). 서버 오류 코드 `REPORT_INPUT_CHANGED`의 기본 문장과 같습니다. */
const INPUT_CHANGED_GUIDE = "보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 다시 생성한 뒤 승인해 주세요.";

/** 보고서 날짜. 일일 리포트는 보고 날짜, 없으면 만든 날짜. */
const reportDateText = (report: ReportDetail) => formatKstDate(report.reportDate ?? report.createdAt);

/**
 * 위쪽 띠: 대상자, 상태, 이상 소견 사유(코드별 한 줄), "AI 생성 실패" 안내, "입력이 바뀜" 안내, 생성 모델 이름(명세 05장 SW-030).
 * 일일 리포트 본문이 있으면 날짜는 "오늘의 한 줄 요약" 카드 제목 줄 오른쪽에 보이고, 없을 때만 여기에 둡니다.
 */
function TopBand({ report, showDate, onRegenerate }: { report: ReportDetail; showDate: boolean; onRegenerate?: () => void }) {
  return (
    <section className="flex flex-col gap-2" aria-label="보고서 요약">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{report.recipient.name}</strong>
        {showDate ? <span className="text-meta text-fg-subtle">{reportDateText(report)}</span> : null}
        <Badge tone="gray">{REPORT_TYPE_LABEL[report.type]}</Badge>
        <Badge tone="information">{REPORT_STATUS_LABEL[report.status]}</Badge>
        {report.isTest ? <Badge tone="gray">테스트</Badge> : null}
        {/* 다시 생성은 이름줄 오른쪽 새로고침 아이콘(12/22 사용자 결정). 누르면 확인 창이 먼저 뜹니다. */}
        {onRegenerate ? (
          <button type="button" className="cn-iconbtn ml-auto" aria-label="다시 생성" onClick={onRegenerate}>
            <Icon name="refresh" />
          </button>
        ) : null}
      </div>
      {report.anomalyReasons.length > 0 ? (
        // 이상 소견: 코드별 한 줄을 세로로 늘어놓지 않고 알약 칩으로 모아 높이를 줄입니다(12/22 사용자 지적).
        <Card title="이상 소견" titleAs="h2" aside={`${report.anomalyReasons.length}건`} role="status">
          <ul className="cn-anomaly-list">
            {anomalyReasonLines(report.anomalyReasons).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Card>
      ) : null}
      {report.isAiGenerationFailed ? (
        <Alert tone="danger" title="AI 생성 실패">
          AI 문장을 만들지 못했습니다. 수치와 표는 그대로 보입니다.
        </Alert>
      ) : null}
      {/* 표시가 켜진 판은 승인되지 않습니다(409 `REPORT_INPUT_CHANGED`). 다시 생성하면 꺼집니다(F-VLOG-02 8번, #972). */}
      {report.isInputChanged ? (
        <Alert tone="warning" title="입력이 바뀜">
          {INPUT_CHANGED_GUIDE}
        </Alert>
      ) : null}
      <p className="cn-modelnote">생성 모델: {report.modelName ?? "없음"}</p>
    </section>
  );
}

/**
 * 본문과 근거. 검토 화면(`SW-030`·`SW-031`)은 PC에서 좌우 두 칸으로 놓아 문장과 근거를 견주며 승인합니다(명세 05장).
 * 모바일과 읽기 전용인 보고서 보기(`ST-060`)는 탭입니다.
 */
function BodyAndEvidence({ body, evidence, split }: { body: React.ReactNode; evidence: React.ReactNode; split: boolean }) {
  const isWide = useIsWide();
  const [tab, setTab] = useState<"body" | "evidence">("body");
  if (split && isWide) {
    return (
      <div className="grid grid-cols-2 items-start gap-4">
        <section className="flex min-w-0 flex-col gap-3" aria-label="본문">
          {body}
        </section>
        <section className="flex min-w-0 flex-col gap-3" aria-label="근거">
          {evidence}
        </section>
      </div>
    );
  }
  return (
    <Tabs
      label="본문과 근거"
      current={tab}
      onSelect={setTab}
      items={[
        { key: "body", label: "본문", content: <div className="flex flex-col gap-3">{body}</div> },
        { key: "evidence", label: "근거", content: <div className="flex flex-col gap-3">{evidence}</div> },
      ]}
    />
  );
}

/**
 * SW-030 일일 리포트 검토·SW-031 사건 보고서 검토·ST-060 보고서 보기(명세 05장, 04 F-RPT-04·05).
 * 검토 대기인 보고서를 사회복지사가 열면 문장을 고치고 승인할 수 있고, 그 밖(생활지원사, 승인·전달·반려된 보고서)은 읽기 전용입니다.
 *
 * 일일 리포트의 사건 링크(#399)로 `/sw/reports/A`에서 `/sw/reports/B`로 가면 같은 라우트라 React가 화면을 다시 만들지 않습니다.
 * 그래서 보고서마다 `key`를 줘서 본문 화면 전체를 새로 만듭니다(#444). 확인 창·오류·승인 요청 상태가 앞 보고서 것이 남지 않습니다.
 */
export function ReportReview() {
  const { reportId = "" } = useParams();
  return <ReportReviewBody key={reportId} reportId={reportId} />;
}

function ReportReviewBody({ reportId }: { reportId: string }) {
  const navigate = useNavigate();
  const { me } = useSession();
  const report = useReport(reportId);
  const data = report.data;
  useChatScope({ recipientId: data?.recipient.id });

  const isSocialWorker = me?.role === "SOCIAL_WORKER";
  const canReview = isSocialWorker && data?.status === "PENDING_REVIEW" && data.content !== null;
  const title = !data || canReview ? "보고서 검토" : "보고서 보기";
  const back = () => (isSocialWorker ? navigate(ROUTES.socialWorkerReports) : navigate(-1));

  return (
    <AppShell title={title} onBack={back} wide={canReview}>
      {report.isPending ? (
        <ListState state="loading" />
      ) : report.isError && !data ? (
        isInaccessible(report.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void report.refetch()} />
        )
      ) : data ? (
        <ReportContent report={data} canReview={canReview} isSocialWorker={isSocialWorker} onReload={() => void report.refetch()} />
      ) : null}
    </AppShell>
  );
}

interface ReportContentProps {
  report: ReportDetail;
  canReview: boolean;
  isSocialWorker: boolean;
  onReload: () => void;
}

function ReportContent({ report, canReview, isSocialWorker, onReload }: ReportContentProps) {
  const navigate = useNavigate();
  const approve = useApproveReport(report.id);
  const edit = useEditReport(report.id);
  const regenerate = useRegenerateReport(report.id);
  const [confirming, setConfirming] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [failure, setFailure] = useState<{ title: string; message: string; isStale: boolean } | null>(null);
  const [previewing, setPreviewing] = useState<ReportPreviewAudience | null>(null);
  /** 이 화면에서 열어 본 전달본. 보고서를 고쳐 버전이 바뀌거나 결과 분류가 바뀌면 다시 열어야 합니다. */
  const [seen, setSeen] = useState<{ version: number; audiences: ReportPreviewAudience[] }>({ version: report.version, audiences: [] });

  const isIncident = report.type === "INCIDENT";
  // 승인 확인 창의 받는 곳도 미리 보기 응답에서 옵니다.
  const preview = useReportPreview(report.id, report.version, previewing ?? (confirming ? "AGENCY" : null));
  if (previewing && preview.data?.audience === previewing && !preview.isFetching) {
    const audiences = seen.version === report.version ? seen.audiences : [];
    if (!audiences.includes(previewing)) setSeen({ version: report.version, audiences: [...audiences, previewing] });
  }
  const seenBoth = seen.version === report.version && seen.audiences.length === 2;

  // 결과 분류는 사건 상세에서 읽습니다(보고서 응답에는 없음).
  const incident = useIncidentDetail(isIncident ? (report.incidentId ?? "") : "").query;
  const outcome = incident.data?.outcome ?? null;
  const outcomeText = outcome ? REPORT_OUTCOME_LABEL[outcome] : incident.isError ? "불러오지 못했습니다" : "아직 없습니다";
  // 검토 중인 사건 보고서에는 읽기 카드 대신 `ST-031`과 같은 결과 분류 칩을 둡니다(05장 SW-031 "결과 분류 입력", 이슈 1076).
  // 저장하면 받아 둔 사건 상세가 바뀌어 아래 승인 안내도 함께 바뀝니다.
  const outcomeEditor = canReview && isIncident && incident.data ? <OutcomeCard detail={incident.data} /> : null;
  // 결과 분류를 저장하면 서버가 검토 대기 보고서의 본문 "결과 확인"을 다시 채웁니다(판 번호는 그대로).
  // 처음 받은 값과 달라지면 보고서를 다시 받아, 칩과 본문이 서로 다른 값을 보이지 않게 합니다(PR 1077 검토 지적).
  // 전달본의 "결과 확인"도 바뀌므로 열어 본 표시를 지웁니다(이슈 1131). 다른 사람이 바꿔 실시간으로 받은 때에는
  // 옛 전달본이 다시 "열어 봄"으로 표시되거나 그대로 승인되지 않게, 열려 있던 미리 보기와 승인 확인 창도 닫습니다.
  const savedOutcome = incident.data ? `${incident.data.id}:${incident.data.outcome ?? ""}:${incident.data.falseAlarmReason ?? ""}` : null;
  const seenOutcome = useRef<string | null>(null);
  useEffect(() => {
    if (savedOutcome === null) return;
    const before = seenOutcome.current;
    seenOutcome.current = savedOutcome;
    if (before === null || before === savedOutcome || before.split(":")[0] !== savedOutcome.split(":")[0]) return;
    setSeen({ version: report.version, audiences: [] });
    setPreviewing(null);
    setConfirming(false);
    onReload();
  }, [savedOutcome, onReload, report.version]);

  const approveNote = !isIncident
    ? report.isInputChanged
      ? "다시 생성한 뒤 승인할 수 있습니다"
      : null
    : !outcome
      ? "결과 분류가 필요합니다"
      : !seenBoth
        ? "기관용·보호자용 미리 보기를 모두 열어야 승인할 수 있습니다"
        : null;

  const editor: Editor = {
    busy: edit.isPending,
    save: async (changes) => {
      setFailure(null);
      try {
        await edit.mutateAsync({ version: report.version, changes });
        return true;
      } catch (error) {
        const isStale = error instanceof ApiError && error.code === "REPORT_VERSION_CONFLICT";
        setFailure({
          title: "저장하지 못했습니다",
          message: isStale ? "다른 사람이 먼저 수정했습니다" : error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요.",
          isStale,
        });
        return false;
      }
    },
  };

  const submit = () => {
    setFailure(null);
    approve.mutate(undefined, {
      // 승인하면 전달 현황(`SW-033`)으로 갑니다(명세 05장 흐름 5). 뒤로 가기가 승인한 보고서 화면으로 돌아오지 않게 바꿔 끼웁니다.
      onSuccess: () => navigate(ROUTES.reportDeliveries(report.id), { replace: true, state: { approved: true } satisfies ReportListLocationState }),
      onError: (error) => {
        setConfirming(false);
        // "입력이 바뀜"으로 막히면(다른 사람이 막 기록을 고친 경우) 위쪽 띠와 같은 안내를 띄웁니다. 보고서는 승인 훅이 다시 불러옵니다.
        const message = error instanceof ApiError ? (error.code === "REPORT_INPUT_CHANGED" ? INPUT_CHANGED_GUIDE : error.message) : "잠시 뒤 다시 시도해 주세요.";
        setFailure({ title: "승인하지 못했습니다", message, isStale: false });
      },
    });
  };

  /** "다시 생성"(F-RPT-10). 성공하면 보고서를 다시 받아 "만들고 있습니다"가 보입니다. */
  const submitRegeneration = () => {
    setFailure(null);
    regenerate.mutate(undefined, {
      onSuccess: () => setRegenerating(false),
      onError: (error) => {
        setRegenerating(false);
        setFailure({ title: "다시 생성하지 못했습니다", message: error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요.", isStale: false });
      },
    });
  };

  const hasDailyBody = report.type === "DAILY" && report.content !== null;
  const body =
    report.content === null ? (
      <Alert tone="info">보고서 본문을 아직 만들고 있습니다.</Alert>
    ) : report.type === "DAILY" ? (
      <DailyBody content={report.content as DailyReportContent} date={reportDateText(report)} />
    ) : (
      <IncidentBody content={report.content as IncidentReportContent} outcomeText={outcomeEditor ? null : outcomeText} />
    );

  return (
    <>
      <TopBand report={report} showDate={!hasDailyBody} onRegenerate={canReview ? () => setRegenerating(true) : undefined} />
      {failure ? (
        <Alert tone="danger" title={failure.title}>
          {failure.message}
          {failure.isStale ? (
            <Button
              size="small"
              variant="secondary"
              onClick={() => {
                setFailure(null);
                onReload();
              }}
            >
              새로 불러오기
            </Button>
          ) : null}
        </Alert>
      ) : null}
      {report.status === "APPROVED" || report.status === "DELIVERED" ? (
        <Alert tone="success">
          <p>이미 승인된 보고서입니다.</p>
          {report.approvedAt ? <p>승인 {formatKstDateTime(report.approvedAt)}</p> : null}
        </Alert>
      ) : null}
      {report.rejection ? <RejectionNotice rejection={report.rejection} /> : null}
      <EditorContext.Provider value={canReview ? editor : null}>
        <BodyAndEvidence body={body} evidence={<Evidence report={report} />} split={canReview} />
      </EditorContext.Provider>
      {outcomeEditor}
      <div className="flex flex-col gap-2">
        {isIncident && report.incidentId ? (
          <Button block variant="secondary" className="cn-act-gray" onClick={() => navigate(ROUTES.incident(report.incidentId!))}>
            사건 기록 보기
          </Button>
        ) : null}
        {canReview ? (
          <div className="flex gap-2">
            {(["AGENCY", "GUARDIAN"] as const).map((audience) => (
              <Button key={audience} variant="secondary" size="medium" className="cn-act-gray flex-1" onClick={() => setPreviewing(audience)}>
                {AUDIENCE_LABEL[audience]} 미리 보기
              </Button>
            ))}
          </div>
        ) : null}
        {isSocialWorker && ["APPROVED", "DELIVERED", "DELIVERY_FAILED"].includes(report.status) ? (
          <Button block variant="secondary" className="cn-act-gray" onClick={() => navigate(ROUTES.reportDeliveries(report.id))}>
            전달 현황
          </Button>
        ) : null}
      </div>
      {/* 승인은 오른쪽 초록, 반려는 왼쪽 회색으로 화면 맨 아래에 고정합니다(12/22 사용자 결정). 목록으로는 위쪽 뒤로 가기가 대신합니다.
          반려는 일일 리포트와 사건 보고서(`P1`, F-RPT-06 끝, G-96, #178) 모두에 둡니다. */}
      {canReview ? (
        <ActionBar label="검토" note={approveNote}>
          <Button variant="secondary" className="cn-act-gray" disabled={edit.isPending} onClick={() => setRejecting(true)}>
            반려
          </Button>
          <Button variant="primary" disabled={approveNote !== null || edit.isPending} onClick={() => setConfirming(true)}>
            승인
          </Button>
        </ActionBar>
      ) : null}
      {rejecting ? (
        <ReportRejection
          reportId={report.id}
          isIncident={isIncident}
          onClose={() => setRejecting(false)}
          onRejected={() => navigate(ROUTES.socialWorkerReports, { state: { rejected: true } satisfies ReportListLocationState })}
        />
      ) : null}
      <ReportPreview audience={previewing} onAudience={setPreviewing} onClose={() => setPreviewing(null)} isTest={report.isTest} preview={preview} />
      <ConfirmDialog
        open={regenerating}
        title="보고서를 다시 생성할까요?"
        confirmLabel="다시 생성"
        onConfirm={submitRegeneration}
        onCancel={() => setRegenerating(false)}
        busy={regenerate.isPending}
      >
        <p>보고서를 처음부터 다시 만듭니다.</p>
        <p>직접 고친 내용은 새 보고서에 들어가지 않고, 변경 기록에만 남습니다.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming}
        title="이 보고서를 승인할까요?"
        confirmLabel="승인하고 전달"
        onConfirm={submit}
        onCancel={() => setConfirming(false)}
        busy={approve.isPending}
        confirmDisabled={!preview.data}
      >
        <p>승인하면 바로 전달합니다.</p>
        <p>
          {preview.data
            ? `받는 곳: ${recipientsText(preview.data.recipients)}`
            : preview.isError
              ? "받는 곳을 확인하지 못했습니다. 창을 닫고 다시 시도해 주세요."
              : "받는 곳을 확인하고 있습니다."}
        </p>
      </ConfirmDialog>
    </>
  );
}
