import { useId, type InputHTMLAttributes } from "react";
import { cx } from "./cx.js";

export type SwitchProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size" | "role" | "checked" | "aria-label"> & {
  /** 화면 읽기 도구가 읽을 이름. 무엇을 켜고 끄는지 적습니다(예: "안방 데모 모드"). 켜짐·꺼짐은 따로 읽힙니다. */
  label: string;
  checked: boolean;
};

/** KRDS 토글(`krds-form-toggle-switch`). 켜고 끄는 설정에 씁니다. 이름은 보이지 않으므로 표의 열 제목처럼 옆에 보이는 이름을 따로 둡니다. */
export function Switch({ label, checked, id, className, ...rest }: SwitchProps) {
  const autoId = useId();
  const inputId = id ?? `cn-switch-${autoId}`;
  return (
    <span className={cx("krds-form-toggle-switch large cn-switch", className)}>
      <input id={inputId} type="checkbox" role="switch" aria-label={label} checked={checked} {...rest} />
      <label htmlFor={inputId}>
        <span className="switch-toggle">
          <i />
        </span>
      </label>
    </span>
  );
}
