import { useId, type ReactNode, type SelectHTMLAttributes } from "react";
import { cx } from "./cx.js";

export interface SelectOption {
  value: string;
  label: string;
}

export type SelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, "size" | "children"> & {
  label: ReactNode;
  options: readonly SelectOption[];
  /** 맨 위의 "고르지 않음" 선택지 문구. 고르면 값이 빈 문자열입니다. 없으면 두지 않습니다. */
  placeholder?: string;
  /** 선택 상자 아래 도움말 */
  hint?: ReactNode;
  /** 오류 문구. 있으면 선택 상자를 오류 상태로 보입니다. */
  error?: ReactNode;
  size?: "small" | "medium" | "large";
};

/** KRDS 선택 상자(`form-group` + `krds-form-select`). 고를 값이 많아 `ChoiceChips`로 늘어놓기 어려울 때 씁니다. */
export function Select({ label, options, placeholder, hint, error, size, id, className, ...rest }: SelectProps) {
  const autoId = useId();
  const selectId = id ?? `cn-select-${autoId}`;
  const hintId = hint ? `${selectId}-hint` : undefined;
  const errorId = error ? `${selectId}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cx("form-group", className)}>
      <div className="form-tit">
        <label htmlFor={selectId}>{label}</label>
      </div>
      <div className={cx("form-conts", error ? "is-error" : undefined)}>
        <select
          id={selectId}
          className={cx("krds-form-select", size)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          {...rest}
        >
          {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <p id={errorId} className="form-hint-invalid">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="form-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
