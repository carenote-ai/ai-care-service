import type { DuplicateResolution } from "@ai-care/contracts";
import { Alert, Button, ListState, Modal } from "@ai-care/ui";
import { useId } from "react";
import { fieldLabel, formatFieldValue } from "../../features/visitLog/labels.js";
import { useVisitLog } from "../../features/visitLog/queries.js";
import { summaryRows, type SummaryInput } from "../../features/visitLog/view.js";

export interface DuplicateChoiceProps {
  open: boolean;
  /** 409 `VISIT_LOG_DUPLICATE`의 `details.existingVisitLogId` */
  existingVisitLogId: string | null;
  /** 지금 저장하려는 새 기록 */
  incoming: SummaryInput;
  /** 대상자 이름(안내 한 줄에 씀). 모르면 `null` */
  recipientName?: string | null;
  /** 고른 값으로 다시 보내는 중 */
  busy: boolean;
  /** 고른 값으로 다시 보냈는데 실패했을 때의 오류 문구(공통 오류 메시지 그대로). 창을 닫지 않고 창 안에 보이며, 다시 고르거나 닫을 수 있습니다. */
  error?: string | null;
  onChoose: (resolution: DuplicateResolution) => void;
  /** 고르지 않고 닫기(저장하지 않고 폼으로 돌아감) */
  onClose: () => void;
}

const CHOICES: ReadonlyArray<{ resolution: DuplicateResolution; label: string; hint?: string }> = [
  { resolution: "KEEP_EXISTING", label: "기존 기록 유지" },
  { resolution: "REPLACE", label: "새 기록으로 교체" },
  { resolution: "KEEP_BOTH", label: "둘 다 유지", hint: "같은 날 방문과 전화가 따로 있었을 때" },
];

/** 한 기록의 요약(일자, 방문·전화, 시각, 입력 경로, 주요 항목). 첫 줄은 "방문 · 10:05~10:35"처럼 묶습니다. */
function Summary({ title, rows }: { title: string; rows: Array<{ label: string; value: string }> }) {
  const of = (label: string) => rows.find((r) => r.label === label)?.value ?? "—";
  const rest = rows.filter((r) => !["일자", "제공 형태", "시각"].includes(r.label));
  return (
    <dl aria-label={title}>
      <dt>{title}</dt>
      <dd>{`${of("제공 형태")} · ${of("시각")}`}</dd>
      {rest.map((row) => (
        <dd key={row.label}>
          <span>{`${row.label} `}</span>
          {row.value}
        </dd>
      ))}
    </dl>
  );
}

/**
 * CW-021 중복 기록 선택 (아래에서 올라오는 창). 같은 대상자·같은 날짜의 확정 기록과 새 기록을 나란히 보이고 셋 중 하나를 고릅니다(명세 04 F-VLOG-05, 05장 `CW-021`).
 * 폼 저장(`CW-020`)과 추출 결과 확인 완료(`CW-031`)가 함께 씁니다. 모양은 시안(`cw-020-form.html` 중복 기록)입니다.
 * "둘 다 유지"는 `[제안]`이고 같은 날 방문과 전화가 따로 있었을 때 고릅니다.
 */
export function DuplicateChoice({ open, existingVisitLogId, incoming, recipientName = null, busy, error = null, onChoose, onClose }: DuplicateChoiceProps) {
  const hintId = useId();
  const existing = useVisitLog(open ? existingVisitLogId : null);
  // 전화 기록에만 있는 줄(수신 여부)은 두 기록 가운데 전화가 있을 때만 보입니다. 둘 다 방문이면 "수신 여부 —"만 남습니다(#1064).
  const hasPhone = incoming.fields.serviceType === "PHONE" || existing.data?.fields.serviceType === "PHONE";
  const visible = (rows: Array<{ label: string; value: string }>) => (hasPhone ? rows : rows.filter((row) => row.label !== fieldLabel("callResult")));
  const incomingRows = visible(summaryRows(incoming));
  const existingRows = existing.data ? visible(summaryRows({ fields: existing.data.fields as Record<string, unknown>, source: existing.data.source })) : null;
  const date = formatFieldValue("visitDate", incoming.fields.visitDate);
  const who = [recipientName ? `${recipientName} 님` : null, date].filter(Boolean).join(" · ");

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title="같은 날짜의 기록이 있습니다" placement="bottom">
      <div className="flex flex-col gap-4">
        <p className="cn-dup-sub">{`${who ? `${who}. ` : ""}어느 기록을 남길지 골라 주세요.`}</p>
        {existing.isPending ? (
          <ListState state="loading" />
        ) : existing.isError || !existingRows ? (
          <Alert tone="warning">기존 기록을 불러오지 못했습니다.</Alert>
        ) : (
          <div className="cn-dup" role="group" aria-label="기존 기록과 새 기록">
            <Summary title="기존 기록" rows={existingRows} />
            <Summary title="새 기록" rows={incomingRows} />
          </div>
        )}
        {error ? (
          <Alert tone="danger" title="저장하지 못했습니다">
            {error}
          </Alert>
        ) : null}
        <div className="cn-dup-acts" role="group" aria-label="고르기">
          {CHOICES.map((choice) => (
            <Button
              key={choice.resolution}
              block
              variant="secondary"
              size="medium"
              className="cn-act-gray"
              disabled={busy}
              aria-label={choice.label}
              aria-describedby={choice.hint ? hintId : undefined}
              onClick={() => onChoose(choice.resolution)}
            >
              {choice.label}
              {choice.hint ? <small id={hintId}>{choice.hint}</small> : null}
            </Button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
