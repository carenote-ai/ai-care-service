import { Alert, ChoiceChips, ConfirmDialog, TextArea } from "@ai-care/ui";
import { ACTION_MEMO_MAX_LENGTH, type ChosenCloseMethod } from "../../api/index.js";
import { CLOSE_METHOD_CHOICES, CONFIRM_DETAIL, CONFIRM_HEADLINE, needsCloseMethod } from "../../features/incident/actionConfirm.js";
import type { FlowPhase } from "../../features/incident/useActionFlow.js";
import type { ActionButtonKey } from "../../features/incident/view.js";

export interface ActionConfirmProps {
  /** 대상자 이름. 여러 사건 가운데 다른 집의 사건에 조치하는 것을 막으려고 가장 크게 보입니다. */
  recipientName: string;
  actionKey: ActionButtonKey;
  closeMethod: ChosenCloseMethod | null;
  memo: string;
  /** 저장 중이면 두 버튼을 막고, 실패했으면 확인 버튼이 "재시도"가 됩니다. */
  phase: FlowPhase;
  /** 저장에 실패했을 때 창 안에 보일 문구 */
  message: string | null;
  /** "확인"을 누를 수 있는지(종료 수단을 골랐는지) */
  isConfirmable: boolean;
  onCloseMethod: (method: ChosenCloseMethod) => void;
  onMemo: (memo: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

const CONFIRM_LABEL: Record<FlowPhase, string> = {
  editing: "확인",
  saving: "저장 중…",
  failed: "재시도",
  rejected: "확인",
};

/**
 * ST-021 조치 확인 (아래에서 올라오는 창, 명세 05장). 대상자 이름과 고른 조치를 크게 다시 보여 주고, 종료 수단(오탐·현장 대응만)과 메모(선택)를 받아
 * "확인"을 누르면 저장합니다. 오탐과 현장 대응은 종료 수단을 골라야 "확인"이 눌리고, 119 신고는 수단을 묻지 않습니다.
 */
export function ActionConfirm(props: ActionConfirmProps) {
  const { actionKey, phase } = props;
  const saving = phase === "saving";
  return (
    <ConfirmDialog
      open
      sheet
      title="조치 확인"
      confirmLabel={CONFIRM_LABEL[phase]}
      tone={actionKey === "CALL_119" ? "danger" : "default"}
      busy={saving}
      confirmDisabled={!props.isConfirmable}
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col items-center gap-2 text-center">
          <p className="text-huge font-bold text-fg-strong">{props.recipientName} 님</p>
          <p className="text-big font-bold text-fg-primary">{CONFIRM_HEADLINE[actionKey]}</p>
          {CONFIRM_DETAIL[actionKey] ? <p className="text-fg-subtle">{CONFIRM_DETAIL[actionKey]}</p> : null}
        </div>

        {needsCloseMethod(actionKey) ? (
          <ChoiceChips label="종료 수단" options={CLOSE_METHOD_CHOICES} value={props.closeMethod} onChange={props.onCloseMethod} disabled={saving} />
        ) : null}

        <TextArea label="메모(선택)" value={props.memo} onChange={props.onMemo} maxLength={ACTION_MEMO_MAX_LENGTH} disabled={saving} />

        {props.message ? <Alert tone="danger">{props.message}</Alert> : null}
      </div>
    </ConfirmDialog>
  );
}
