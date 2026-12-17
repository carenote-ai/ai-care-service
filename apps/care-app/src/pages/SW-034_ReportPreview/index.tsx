import { Alert, Button, ListState, Modal } from "@ai-care/ui";
import type { DailyReportContent, GuardianDailyReportCopy, GuardianIncidentReportCopy, IncidentReportContent, ReportPreviewAudience } from "@ai-care/contracts";
import type { ReportPreviewResponse } from "../../api/index.js";
import { DailyBody, IncidentBody } from "../../features/reports/ReportBody.js";
import { EditorContext } from "../../features/reports/Editing.js";
import { GuardianDailyView, GuardianIncidentView } from "../../features/reports/GuardianCopy.js";

export const AUDIENCE_LABEL: Record<ReportPreviewAudience, string> = { AGENCY: "기관용", GUARDIAN: "보호자용" };

/** 받는 곳 한 줄. 승인 확인 창과 같이 씁니다. */
export function recipientsText(recipients: ReportPreviewResponse["recipients"]): string {
  const parts = [
    ...(recipients.agencyEmail ? [`기관 ${recipients.agencyEmail}`] : []),
    ...(recipients.guardianCount > 0 ? [`보호자 ${recipients.guardianCount}명`] : []),
  ];
  return parts.length === 0 ? "받는 곳이 없어 승인만 됩니다" : parts.join(", ");
}

function Copy({ preview }: { preview: ReportPreviewResponse }) {
  if (preview.audience === "GUARDIAN") {
    return preview.type === "DAILY" ? (
      <GuardianDailyView copy={preview.copy as unknown as GuardianDailyReportCopy} />
    ) : (
      <GuardianIncidentView copy={preview.copy as unknown as GuardianIncidentReportCopy} />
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
