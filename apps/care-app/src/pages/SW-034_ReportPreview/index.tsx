import { Alert, Button, Card, InfoRows, ListState, Modal, formatKstDate, formatKstDateTime } from "@ai-care/ui";
import type { DailyReportContent, IncidentHandling, IncidentReportContent, IncidentType, ReportPreviewAudience } from "@ai-care/contracts";
import type { ReportPreviewResponse } from "../../api/index.js";
import { DailyBody, IncidentBody } from "../../features/reports/ReportBody.js";
import { EditorContext } from "../../features/reports/Editing.js";
import { INCIDENT_HANDLING_LABEL, activityText, guardianEmotionText, healthText, mealText, medicationText } from "../../features/reports/labels.js";

export const AUDIENCE_LABEL: Record<ReportPreviewAudience, string> = { AGENCY: "기관용", GUARDIAN: "보호자용" };

const INCIDENT_TYPE: Record<IncidentType, string> = { FALL: "낙상 의심", HELP_REQUEST: "도움 요청", LYING_LONG: "장시간 누움" };

/** 받는 곳 한 줄. 승인 확인 창과 같이 씁니다. */
export function recipientsText(recipients: ReportPreviewResponse["recipients"]): string {
  const parts = [
    ...(recipients.agencyEmail ? [`기관 ${recipients.agencyEmail}`] : []),
    ...(recipients.guardianCount > 0 ? [`보호자 ${recipients.guardianCount}명`] : []),
  ];
  return parts.length === 0 ? "받는 곳이 없어 승인만 됩니다" : parts.join(", ");
}

interface GuardianDaily {
  date: string;
  recipientName: string;
  summaryLine: string;
  overallStatus: DailyReportContent["overallStatus"] & { emotion: string | null };
  activity: { postureMinutes: DailyReportContent["activity"]["postureMinutes"] };
  visitLogs: Array<{ serviceName: string; startTime: string | null; endTime: string | null }>;
  incidents: Array<{ type: IncidentType; detectedAt: string | null; handling: IncidentHandling | null }>;
  recommendations: string[];
  agency: { name: string; phone: string | null };
}

interface GuardianIncident {
  summaryLine: string;
  agency: { name: string; phone: string | null };
  /** 서버는 이름이 없으면 `null`을 줍니다. */
  recipientName: string | null;
  detectedAt: string;
  place: string | null;
  handling: IncidentHandling | null;
  planSummary: string | null;
}

const contact = (agency: GuardianDaily["agency"]) => [agency.name, agency.phone].filter(Boolean).join(" · ");

function GuardianDailyView({ copy }: { copy: GuardianDaily }) {
  const s = copy.overallStatus;
  const p = copy.activity.postureMinutes;
  return (
    <>
      <Card title={`${copy.recipientName} 어르신`} titleAs="h3" aside={formatKstDate(copy.date)}>
        <p>{copy.summaryLine}</p>
      </Card>
      <Card title="상태" titleAs="h3">
        <InfoRows
          rows={[
            { label: "활동", value: activityText(s.activity) },
            { label: "건강", value: healthText(s.health) },
            { label: "식사", value: mealText(s.meal) },
            { label: "복약", value: medicationText(s.medication) },
            { label: "정서", value: guardianEmotionText(s.emotion) },
            { label: "서 있음 · 앉음 · 누움", value: `${p.standing}분 · ${p.sitting}분 · ${p.lying}분` },
          ]}
        />
      </Card>
      {copy.visitLogs.length > 0 ? (
        <Card title="방문" titleAs="h3">
          {copy.visitLogs.map((v, i) => (
            <p key={i}>
              {v.serviceName} {v.startTime ?? "?"}~{v.endTime ?? "?"}
            </p>
          ))}
        </Card>
      ) : null}
      {copy.incidents.length > 0 ? (
        <Card title="있었던 일" titleAs="h3">
          {copy.incidents.map((i, n) => (
            <p key={n}>
              {[i.detectedAt ? formatKstDateTime(i.detectedAt) : null, INCIDENT_TYPE[i.type], i.handling ? INCIDENT_HANDLING_LABEL[i.handling] : null]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ))}
        </Card>
      ) : null}
      {copy.recommendations.length > 0 ? (
        <Card title="이렇게 해 주세요" titleAs="h3">
          {copy.recommendations.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </Card>
      ) : null}
      <p>{contact(copy.agency)}</p>
    </>
  );
}

function GuardianIncidentView({ copy }: { copy: GuardianIncident }) {
  return (
    <>
      <Card title={copy.recipientName ? `${copy.recipientName} 어르신` : "어르신"} titleAs="h3">
        <p>{copy.summaryLine}</p>
        <InfoRows
          rows={[
            { label: "언제", value: formatKstDateTime(copy.detectedAt) },
            { label: "어디서", value: copy.place ?? "기록 없음" },
            { label: "처리", value: copy.handling ? INCIDENT_HANDLING_LABEL[copy.handling] : "확인 중" },
            ...(copy.planSummary ? [{ label: "앞으로", value: copy.planSummary }] : []),
          ]}
        />
      </Card>
      <p>{contact(copy.agency)}</p>
    </>
  );
}

function Copy({ preview }: { preview: ReportPreviewResponse }) {
  if (preview.audience === "GUARDIAN") {
    return preview.type === "DAILY" ? (
      <GuardianDailyView copy={preview.copy as unknown as GuardianDaily} />
    ) : (
      <GuardianIncidentView copy={preview.copy as unknown as GuardianIncident} />
    );
  }
  // 기관용은 원본 본문과 같은 구성이라 본문 부품을 읽기 전용으로 씁니다.
  return (
    <EditorContext.Provider value={null}>
      {preview.type === "DAILY" ? (
        <DailyBody content={{ ...(preview.copy as unknown as DailyReportContent), guardian: undefined as never }} date={(preview.copy as unknown as DailyReportContent).header.when} />
      ) : (
        <IncidentBody content={preview.copy as unknown as IncidentReportContent} outcomeText={null} />
      )}
    </EditorContext.Provider>
  );
}

export interface ReportPreviewProps {
  audience: ReportPreviewAudience | null;
  onAudience: (audience: ReportPreviewAudience) => void;
  onClose: () => void;
  isTest: boolean;
  preview: { data?: ReportPreviewResponse | undefined; isError: boolean; refetch: () => unknown };
}

/** SW-034 전달본 미리 보기(명세 05장). 검토 화면 위의 창이라 "열어 봤음"이 그 화면에 남습니다. */
export function ReportPreview({ audience, onAudience, onClose, isTest, preview }: ReportPreviewProps) {
  const data = preview.data;
  return (
    <Modal open={audience !== null} onClose={onClose} title={`${isTest ? "[테스트] " : ""}전달본 미리 보기`} size="lg">
      <div className="flex flex-col gap-3">
        <div className="flex gap-2" role="group" aria-label="전달본 종류">
          {(["AGENCY", "GUARDIAN"] as const).map((key) => (
            <Button key={key} size="small" variant={key === audience ? "primary" : "secondary"} aria-pressed={key === audience} onClick={() => onAudience(key)}>
              {AUDIENCE_LABEL[key]}
            </Button>
          ))}
        </div>
        {preview.isError ? (
          <ListState state="error" onRetry={() => void preview.refetch()} />
        ) : !data ? (
          <ListState state="loading" />
        ) : (
          <>
            <p>받는 곳: {recipientsText(data.recipients)}</p>
            {data.omitted.length > 0 ? (
              <Alert tone="info" title="보호자용에서 뺀 항목">
                {data.omitted.join(", ")}
              </Alert>
            ) : null}
            <Copy preview={data} />
          </>
        )}
      </div>
    </Modal>
  );
}
