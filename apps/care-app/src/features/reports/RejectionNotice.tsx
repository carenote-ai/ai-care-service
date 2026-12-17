import { Alert } from "@ai-care/ui";
import type { ReportDetail } from "../../api/index.js";
import { fieldLabel } from "../visitLog/labels.js";

/** 반려 사유와 누락 항목(`ST-071`, 반려된 보고서 보기). AI 정리에 실패했으면 사유만 보여 줍니다. */
export function RejectionNotice({ rejection }: { rejection: NonNullable<ReportDetail["rejection"]> }) {
  return (
    <Alert tone="warning" title={`반려 사유 (${rejection.rejectedByName})`}>
      <p>{rejection.reason}</p>
      {rejection.missingItems && rejection.missingItems.length > 0 ? (
        <ul aria-label="누락 항목">
          {rejection.missingItems.map((item) => (
            <li key={item.field}>
              <strong>{fieldLabel(item.field)}</strong> · {item.description}
            </li>
          ))}
        </ul>
      ) : null}
    </Alert>
  );
}
