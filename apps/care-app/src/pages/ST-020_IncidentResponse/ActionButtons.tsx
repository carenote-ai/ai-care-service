import { ActionBar, Button } from "@ai-care/ui";
import type { ActionButton, ActionButtonKey } from "../../features/incident/view.js";

export interface ActionButtonsProps {
  buttons: readonly ActionButton[];
  /** 버튼을 눌렀을 때. 확인 창(`ST-021`)을 열고 거기서 확인해야 저장됩니다(#132). handler가 없으면 눌러도 아무 일도 하지 않습니다. */
  onSelect?: (key: ActionButtonKey) => void;
}

/** 조치 버튼 줄(명세 05장 ST-020 요소 8). 화면 아래에 붙어 폭 360px에서도 스크롤 없이 보입니다. */
export function ActionButtons({ buttons, onSelect }: ActionButtonsProps) {
  if (buttons.length === 0) return null;
  return (
    <ActionBar label="조치">
      {buttons.map((button) => (
        <Button
          key={button.key}
          size="medium"
          variant={button.key === "CALL_119" || button.key === "ESCALATE_CHAIN" ? "danger" : button.key === "FALSE_ALARM" ? "secondary" : "primary"}
          className={button.key === "FALSE_ALARM" ? "cn-act-gray" : undefined}
          disabled={button.disabled}
          onClick={() => onSelect?.(button.key)}
        >
          {button.label}
        </Button>
      ))}
    </ActionBar>
  );
}
