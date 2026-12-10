import type { DuplicateResolution } from "@ai-care/contracts";
import { Alert, Button, ListState, Modal } from "@ai-care/ui";
import { useVisitLog } from "../../features/visitLog/queries.js";
import { summaryRows, type SummaryInput } from "../../features/visitLog/view.js";

export interface DuplicateChoiceProps {
  open: boolean;
  /** 409 `VISIT_LOG_DUPLICATE`의 `details.existingVisitLogId` */
  existingVisitLogId: string | null;
  /** 지금 저장하려는 새 기록 */
  incoming: SummaryInput;
  /** 고른 값으로 다시 보내는 중 */
  busy: boolean;
  /** 고른 값으로 다시 보냈는데 실패했을 때의 오류 문구(공통 오류 메시지 그대로). 창을 닫지 않고 창 안에 보이며, 다시 고르거나 닫을 수 있습니다. */
  error?: string | null;
  onChoose: (resolution: DuplicateResolution) => void;
  /** 고르지 않고 닫기(저장하지 않고 폼으로 돌아감) */
  onClose: () => void;
}

const CHOICES: ReadonlyArray<{ resolution: DuplicateResolution; label: string; variant: "primary" | "secondary" }> = [
  { resolution: "KEEP_EXISTING", label: "기존 기록 유지", variant: "secondary" },
  { resolution: "REPLACE", label: "새 기록으로 교체", variant: "primary" },
  { resolution: "KEEP_BOTH", label: "둘 다 유지", variant: "secondary" },
];

/**
 * CW-021 중복 기록 선택 (창). 같은 대상자·같은 날짜의 확정 기록과 새 기록을 나란히 보이고 셋 중 하나를 고릅니다(명세 04 F-VLOG-05, 05장 `CW-021`).
 * 폼 저장(`CW-020`)과 추출 결과 확인 완료(`CW-031`)가 함께 씁니다. 모바일 폭에서도 나란히 보이도록 항목·기존·새 세 열의 표로 보입니다.
 */
export function DuplicateChoice({ open, existingVisitLogId, incoming, busy, error = null, onChoose, onClose }: DuplicateChoiceProps) {
  const existing = useVisitLog(open ? existingVisitLogId : null);
  const incomingRows = summaryRows(incoming);
  const existingRows = existing.data ? summaryRows({ fields: existing.data.fields as Record<string, unknown>, source: existing.data.source }) : null;

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title="같은 날짜의 기록이 있습니다" size="lg">
      <div className="flex flex-col gap-3">
        <p>같은 날 방문과 전화를 따로 했다면 "둘 다 유지"를 고르세요.</p>
        {existing.isPending ? (
          <ListState state="loading" />
        ) : existing.isError || !existingRows ? (
          <Alert tone="warning">기존 기록을 불러오지 못했습니다.</Alert>
        ) : (
          <table className="w-full text-left" aria-label="기존 기록과 새 기록">
            <thead>
              <tr className="border-b border-divider">
                <th scope="col" className="py-2 text-meta text-fg-subtle">
                  항목
                </th>
                <th scope="col" className="py-2 font-bold text-fg-strong">
                  기존 기록
                </th>
                <th scope="col" className="py-2 font-bold text-fg-strong">
                  새 기록
                </th>
              </tr>
            </thead>
            <tbody>
              {incomingRows.map((row, i) => (
                <tr key={row.label} className="border-b border-divider">
                  <th scope="row" className="py-2 text-meta text-fg-subtle">
                    {row.label}
                  </th>
                  <td className="py-2">{existingRows[i]?.value ?? "—"}</td>
                  <td className="py-2">{row.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {error ? (
          <Alert tone="danger" title="저장하지 못했습니다">
            {error}
          </Alert>
        ) : null}
        <div className="flex flex-col gap-2" role="group" aria-label="고르기">
          {CHOICES.map((choice) => (
            <Button key={choice.resolution} block variant={choice.variant} size="medium" disabled={busy} onClick={() => onChoose(choice.resolution)}>
              {choice.label}
            </Button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
