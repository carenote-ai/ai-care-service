import { Card, HourBars, InfoRows, ListState, formatKstDate, formatKstDateTime, formatKstTime } from "@ai-care/ui";
import type { DailyReportContent, IncidentReportContent } from "@ai-care/contracts";
import type { ReportDetail } from "../../api/index.js";
import { useSession } from "../../session/SessionProvider.js";
import { ClipPlayer } from "../incident/ClipPlayer.js";
import { useIncidentClips } from "../incident/queries.js";
import { PlainSection } from "./ReportBody.js";
import { TIMELINE_LABEL, mealText, medicationText, healthText, emotionText } from "./labels.js";
import { useReportRevisions } from "./queries.js";

type VisitLog = NonNullable<ReportDetail["evidence"]>["visitLogs"][number];

const REVISION_REASON = { GENERATED: "AI 생성", EDITED: "수정", REGENERATED: "다시 생성", REJECTED: "반려" } as const;

function VisitLogRecord({ log }: { log: VisitLog }) {
  const rows = [
    { label: "서비스", value: log.serviceType },
    { label: "건강", value: log.health && healthText(log.health as Parameters<typeof healthText>[0]) },
    { label: "식사", value: log.mealStatus && mealText(log.mealStatus as Parameters<typeof mealText>[0]) },
    { label: "복약", value: log.medication && medicationText(log.medication as Parameters<typeof medicationText>[0]) },
    { label: "정서", value: log.emotion && emotionText(log.emotion as Parameters<typeof emotionText>[0]) },
    { label: "특이사항", value: log.specialNote },
    { label: "메모", value: log.memo },
  ];
  return (
    <li className="flex flex-col gap-1">
      <strong>
        {log.careWorkerName} · {log.startTime ?? "?"}~{log.endTime ?? "?"}
      </strong>
      <InfoRows rows={rows.flatMap((row) => (row.value ? [{ label: row.label, value: row.value }] : []))} />
    </li>
  );
}

/** 이전 판과 수정 내역(`GET /reports/{reportId}/revisions`). 사회복지사만 받을 수 있습니다. */
function Revisions({ reportId }: { reportId: string }) {
  const { me } = useSession();
  const allowed = me?.role === "SOCIAL_WORKER";
  const revisions = useReportRevisions(reportId, allowed);
  if (!allowed) return null;
  return (
    <Card title="이전 판과 수정 내역" titleAs="h2">
      {revisions.isPending ? (
        <ListState state="loading" />
      ) : revisions.isError ? (
        <ListState state="error" onRetry={() => void revisions.refetch()} />
      ) : revisions.data.items.length === 0 ? (
        <p className="text-fg-subtle">없음</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {revisions.data.items.map((entry) => (
            <li key={entry.id}>
              <strong>
                {entry.revision}판 · {REVISION_REASON[entry.reason]}
              </strong>
              <span className="text-meta text-fg-subtle">
                {" "}
                {formatKstDate(entry.createdAt)} {formatKstTime(entry.createdAt)} {entry.createdBy?.name ?? "AI"}
              </span>
              {entry.edits.map((edit, i) => (
                <p key={i}>
                  {entry.reason === "REJECTED" ? (
                    `사유: ${edit.after}`
                  ) : (
                    <>
                      <del className="text-fg-subtle">{edit.before ?? "내용 없음"}</del> {edit.after}
                    </>
                  )}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function IncidentClips({ incidentId }: { incidentId: string }) {
  const { me } = useSession();
  return <ClipPlayer query={useIncidentClips(me?.id ?? "", incidentId)} />;
}

/** 검토 근거(F-RPT-04 2번). 일일 리포트는 안부확인 원 기록·활동·당일 사건, 사건 보고서는 타임라인·재생·감지 근거. */
export function Evidence({ report }: { report: ReportDetail }) {
  const visitLogs = report.evidence?.visitLogs ?? [];
  const timeline = report.evidence?.timeline ?? [];
  if (report.type === "INCIDENT") {
    return (
      <>
        <Card title="사건 타임라인" titleAs="h2">
          {timeline.length === 0 ? (
            <p className="text-fg-subtle">기록 없음</p>
          ) : (
            <ul>
              {timeline.map((entry, i) => (
                <li key={i}>
                  {formatKstDateTime(entry.at)} · {TIMELINE_LABEL[entry.kind]}
                </li>
              ))}
            </ul>
          )}
        </Card>
        {report.incidentId ? <IncidentClips incidentId={report.incidentId} /> : null}
        {report.content ? <PlainSection title="감지 근거" value={(report.content as IncidentReportContent).evidence} /> : null}
        <Revisions reportId={report.id} />
      </>
    );
  }
  const content = report.content as DailyReportContent | null;
  return (
    <>
      <Card title="안부확인 원 기록" titleAs="h2">
        {visitLogs.length === 0 ? (
          <p className="text-fg-subtle">기록 없음</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {visitLogs.map((log) => (
              <VisitLogRecord key={log.visitLogId} log={log} />
            ))}
          </ul>
        )}
      </Card>
      <Card title="시간대별 활동" titleAs="h2">
        {content && content.activity.hourly.length > 0 ? (
          <HourBars
            label="시간대별 활동"
            bars={Array.from({ length: 24 }, (_, hour) => ({
              hour,
              value: content.activity.hourly.find((h) => h.hour === hour)?.activityIndex ?? null,
              muted: false,
            }))}
          />
        ) : (
          <p className="text-fg-subtle">기록 없음</p>
        )}
      </Card>
      <Revisions reportId={report.id} />
    </>
  );
}
