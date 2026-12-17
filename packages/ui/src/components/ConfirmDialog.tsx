import type { ReactNode } from "react";
import { Button } from "./Button.js";
import { Modal } from "./Modal.js";

export type ConfirmDialogProps = {
  open: boolean;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
  /** 취소 버튼, Esc, 배경을 눌렀을 때 */
  onCancel: () => void;
  /** 되돌릴 수 없는 위험 동작이면 `danger` (119 신고처럼) */
  tone?: "default" | "danger";
  /** 처리 중이면 두 버튼을 막습니다. */
  busy?: boolean;
  /** 확인 버튼만 막습니다(필요한 입력을 아직 안 했을 때). 취소는 그대로 눌립니다. */
  confirmDisabled?: boolean;
  /** 화면 아래에서 올라오는 창으로 그립니다(조치 확인 `ST-021`). */
  sheet?: boolean;
};

/** 되돌리기 어려운 동작의 확인 창 (명세 05장 11). 닫기(X) 없이 "취소"와 확인 버튼만 둡니다. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = "취소",
  onConfirm,
  onCancel,
  tone = "default",
  busy = false,
  confirmDisabled = false,
  sheet = false,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      // 처리 중에는 Esc·배경 클릭으로 닫지 않습니다.
      onClose={busy ? () => {} : onCancel}
      title={title}
      showClose={false}
      size="sm"
      placement={sheet ? "bottom" : "center"}
      actions={
        <>
          <Button variant="secondary" size="medium" className={sheet ? "cn-act-gray" : undefined} onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} size="medium" onClick={onConfirm} disabled={busy || confirmDisabled}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  );
}
