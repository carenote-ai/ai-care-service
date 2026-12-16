import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, InfoRows, ListState, formatKstDate } from "@ai-care/ui";
import type { DailyReportContent, SourcedText } from "@ai-care/contracts";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden, type ReportDetail } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import {
  INCIDENT_HANDLING_LABEL,
  REPORT_INCIDENT_STATUS_LABEL,
  REPORT_OUTCOME_LABEL,
  REPORT_STATUS_LABEL,
  REPORT_TYPE_LABEL,
  SOURCE_LABEL,
  activityText,
  anomalyCardLines,
  anomalyReasonLines,
  emotionText,
  healthText,
  mealText,
  medicationText,
} from "../../features/reports/labels.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { useApproveReport, useReport } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import type { ReportListLocationState } from "../SW-020_ReportList/index.js";

/** 문장 하나와 작은 출처 표시(`[자동]`·`[입력]`·`[AI]`). 글자가 비어 있으면 "내용 없음". */
function Sourced({ value }: { value: SourcedText }) {
  return (
    <p>
      {value.text === "" ? <span className="text-fg-subtle">내용 없음</span> : value.text}{" "}
      <small className="text-meta text-fg-subtle">[{SOURCE_LABEL[value.source]}]</small>
    </p>
  );
}

const EMPTY = "-";
const timeFormat = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** 감지 시각(ISO)을 한국 시각 `HH:mm`으로. 옛 보고서처럼 값이 없으면 "-". */
function kstTime(at: string | undefined): string {
  if (!at) return EMPTY;
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? EMPTY : timeFormat.format(time);
}

/**
 * 구성 6 낙상 의심 이벤트: 시각 · 사건 번호 · 상태 · 처리 · 결과 분류(값이 있을 때만). 옛 보고서에 없는 칸은 "-".
 * 사건 보고서(`reportId`)가 있으면 줄 끝에 "사건 보고서 보기" 링크를 둡니다. `null`이면(사건 보고서를 아직 만들기 전) 링크 없이 글자만 보입니다.
 * 링크는 보고서 검토 화면(`/sw/reports/{reportId}`)으로 갑니다. 사건 보고서 본문 화면(`SW-031`)이 생기면 그 화면이 이 주소를 이어받습니다.
 */
function IncidentEvents({ incidents }: { incidents: DailyReportContent["incidents"] }) {
  if (incidents.length === 0) return <p className="text-fg-subtle">없음</p>;
  return (
    <ul className="flex flex-col gap-2">
      {incidents.map((incident) => (
        <li key={incident.incidentId} className="flex flex-wrap items-baseline gap-x-2">
          <span>
            {[
              kstTime(incident.detectedAt),
              incident.displayNo,
              incident.status ? REPORT_INCIDENT_STATUS_LABEL[incident.status] : EMPTY,
              incident.handling ? INCIDENT_HANDLING_LABEL[incident.handling] : EMPTY,
              ...(incident.outcome ? [REPORT_OUTCOME_LABEL[incident.outcome]] : []),
            ].join(" · ")}
          </span>
          {incident.reportId ? (
            <Link className="text-fg-primary underline" to={ROUTES.socialWorkerReport(incident.reportId)}>
              사건 보고서 보기
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** 일일 리포트 본문(구성 0~7)을 읽기만 합니다. 수치·표는 코드가 계산한 값이라 고칠 수 없고, 문장 고치기는 중간발표 뒤입니다. */
function DailyBody({ content, date }: { content: DailyReportContent; date: string }) {
  const { header, overallStatus: s, activity, visitLogs, anomalies, incidents, recommendations } = content;
  const p = activity.postureMinutes;
  return (
    <>
      <Card title="대상자와 날짜" titleAs="h2">
        <InfoRows
          rows={[
            { label: "누가", value: header.who },
            { label: "언제", value: header.when },
            { label: "어디서", value: header.where.join(", ") || "기록 없음" },
            { label: "무엇을", value: header.what },
          ]}
        />
      </Card>
      <Card title="오늘의 한 줄 요약" titleAs="h2" aside={date}>
        <Sourced value={content.summaryLine} />
      </Card>
      <Card title="종합 상태" titleAs="h2">
        <InfoRows
          rows={[
            { label: "활동", value: activityText(s.activity) },
            { label: "건강", value: healthText(s.health) },
            { label: "식사", value: `${mealText(s.meal)}${s.mealCount !== null ? ` (${s.mealCount}끼)` : ""}` },
            { label: "복약", value: medicationText(s.medication) },
            { label: "정서", value: emotionText(s.emotion) },
          ]}
        />
      </Card>
      <Card title="활동 요약" titleAs="h2">
        <InfoRows
          rows={[
            { label: "서 있음", value: `${p.standing}분` },
            { label: "앉아 있음", value: `${p.sitting}분` },
            { label: "누워 있음", value: `${p.lying}분` },
            { label: "자리 비움", value: `${p.absent}분` },
          ]}
        />
      </Card>
      <Card title="안부확인 기록" titleAs="h2">
        {visitLogs.length === 0 ? (
          <p className="text-fg-subtle">기록 없음</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {visitLogs.map((log) => (
              <li key={log.visitLogId}>
                <strong>{log.serviceName}</strong>
                <span className="text-meta text-fg-subtle">
                  {" "}
                  {log.startTime ?? "?"}~{log.endTime ?? "?"}
                </span>
                <Sourced value={log.workSummary} />
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="이상 징후" titleAs="h2">
        {anomalies.length === 0 ? (
          <p className="text-fg-subtle">없음</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {anomalyCardLines(anomalies).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="낙상 의심 이벤트" titleAs="h2">
        <IncidentEvents incidents={incidents} />
      </Card>
      <Card title="권고 사항" titleAs="h2">
        {recommendations.length === 0 ? (
          <p className="text-fg-subtle">없음</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {recommendations.map((r, i) => (
              <li key={i}>
                {r.text} <small className="text-meta text-fg-subtle">[{SOURCE_LABEL.AI}]</small>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** 보고서 날짜. 일일 리포트는 보고 날짜, 없으면 만든 날짜. */
const reportDateText = (report: ReportDetail) => formatKstDate(report.reportDate ?? report.createdAt);

/**
 * 위쪽 띠: 대상자, 상태, 이상 소견 사유(코드별 한 줄), "AI 생성 실패" 안내, "입력이 바뀜" 안내, 생성 모델 이름(명세 05장 SW-030).
 * 일일 리포트 본문이 있으면 날짜는 "오늘의 한 줄 요약" 카드 제목 줄 오른쪽에 보이고, 없을 때만 여기에 둡니다.
 */
function TopBand({ report, showDate }: { report: ReportDetail; showDate: boolean }) {
  return (
    <section className="flex flex-col gap-2" aria-label="보고서 요약">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{report.recipient.name}</strong>
        {showDate ? <span className="text-meta text-fg-subtle">{reportDateText(report)}</span> : null}
        <Badge tone="gray">
          {REPORT_TYPE_LABEL[report.type]}
        </Badge>
        <Badge tone="information">{REPORT_STATUS_LABEL[report.status]}</Badge>
        {report.isTest ? <Badge tone="gray">테스트</Badge> : null}
      </div>
      {report.anomalyReasons.length > 0 ? (
        <Alert tone="warning" title="이상 소견">
          <ul>
            {anomalyReasonLines(report.anomalyReasons).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      {report.isAiGenerationFailed ? (
        <Alert tone="danger" title="AI 생성 실패">
          AI 문장을 만들지 못했습니다. 수치와 표는 그대로 보입니다.
        </Alert>
      ) : null}
      {report.isInputChanged ? <Alert tone="info">보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 내용을 확인해 주세요.</Alert> : null}
      <p className="text-meta text-fg-subtle">생성 모델: {report.modelName ?? "없음"}</p>
    </section>
  );
}

/**
 * SW-030 일일 리포트 검토(명세 05장, 04 F-RPT-04·05). 중간발표 범위는 읽기 전용 본문과 승인입니다(모바일 배치 하나).
 * 승인 버튼 → 확인 창 → 승인 → 목록으로. 서버가 409로 거부하면 서버 문구를 보이고 보고서를 다시 받습니다.
 * 받는 곳(기관 이메일·보호자 수)은 서버가 아직 주지 않아 지어내지 않고 보이지 않습니다.
 * 사건 보고서는 서버가 승인을 거부하므로(결과 분류·미리 보기 확인 없음) 그 문구가 그대로 보입니다. 본문 화면(`SW-031`)은 뒤에 만듭니다.
 *
 * 일일 리포트의 사건 링크(#399)로 `/sw/reports/A`에서 `/sw/reports/B`로 가면 같은 라우트라 React가 화면을 다시 만들지 않습니다.
 * 그래서 보고서마다 `key`를 줘서 본문 화면 전체를 새로 만듭니다(#444). 확인 창·승인 오류(`confirming`·`conflict`)뿐 아니라
 * 승인 요청 상태(`approve`)도 앞 보고서 것이 남지 않습니다. 보고서 본문은 TanStack Query 캐시에 있으면 바로 보이고 뒤에서 한 번 다시 받습니다(`key`가 없던 때와 같은 방식).
 */
export function ReportReview() {
  const { reportId = "" } = useParams();
  return <ReportReviewBody key={reportId} reportId={reportId} />;
}

function ReportReviewBody({ reportId }: { reportId: string }) {
  const navigate = useNavigate();
  const { me } = useSession();
  const report = useReport(reportId);
  const approve = useApproveReport(reportId);
  useChatScope({ recipientId: report.data?.recipient.id });
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const toList = () => navigate(ROUTES.socialWorkerReports);
  const back = () => navigate(ROUTES.socialWorkerReports);

  const submit = () => {
    approve.mutate(undefined, {
      onSuccess: () => navigate(ROUTES.socialWorkerReports, { state: { approved: true } satisfies ReportListLocationState }),
      onError: (error) => {
        setConfirming(false);
        setConflict(error instanceof ApiError ? error.message : "승인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      },
    });
  };

  const data = report.data;
  const isSocialWorker = me?.role === "SOCIAL_WORKER";
  const canApprove = isSocialWorker && data?.status === "PENDING_REVIEW";
  const hasDailyBody = data?.type === "DAILY" && data.content !== null;

  return (
    <AppShell title="보고서 검토" onBack={back}>
      {report.isPending ? (
        <ListState state="loading" />
      ) : report.isError && !data ? (
        isForbidden(report.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void report.refetch()} />
        )
      ) : data ? (
        <>
          <TopBand report={data} showDate={!hasDailyBody} />
          {conflict ? (
            <Alert tone="danger" title="승인하지 못했습니다">
              {conflict}
            </Alert>
          ) : null}
          {data.status === "APPROVED" || data.status === "DELIVERED" ? <Alert tone="success">이미 승인된 보고서입니다.</Alert> : null}
          {data.content === null ? (
            <Alert tone="info">보고서 본문을 아직 만들고 있습니다.</Alert>
          ) : data.type === "DAILY" ? (
            <DailyBody content={data.content as DailyReportContent} date={reportDateText(data)} />
          ) : (
            <Alert tone="info">사건 보고서 본문 화면은 준비 중입니다.</Alert>
          )}
          <div className="flex flex-col gap-2">
            {canApprove ? (
              <Button block variant="primary" onClick={() => setConfirming(true)}>
                승인
              </Button>
            ) : null}
            <Button block variant="secondary" onClick={toList}>
              목록으로
            </Button>
          </div>
          <ConfirmDialog
            open={confirming}
            title="이 보고서를 승인할까요?"
            confirmLabel="승인"
            onConfirm={submit}
            onCancel={() => setConfirming(false)}
            busy={approve.isPending}
          >
            승인하면 검토 대기 목록에서 빠집니다.
          </ConfirmDialog>
        </>
      ) : null}
    </AppShell>
  );
}
