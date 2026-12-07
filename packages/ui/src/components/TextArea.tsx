import { useId, type TextareaHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx.js";

export type TextAreaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  /** 입력할 수 있는 글자 수. 있으면 "12/200"처럼 세어 보이고 그 이상은 입력되지 않습니다. */
  maxLength?: number;
  hint?: ReactNode;
};

/** 여러 줄 글자 입력(KRDS `textarea.krds-input`). 글자 수 세기를 포함합니다. */
export function TextArea({ label, value, onChange, maxLength, hint, id, className, ...rest }: TextAreaProps) {
  const autoId = useId();
  const areaId = id ?? `cn-textarea-${autoId}`;
  const hintId = hint ? `${areaId}-hint` : undefined;
  return (
    <div className={cx("form-group", className)}>
      <div className="form-tit">
        <label htmlFor={areaId}>{label}</label>
      </div>
      <div className="form-conts">
        <div className="textarea-wrap">
          <textarea
            id={areaId}
            className="krds-input cn-textarea"
            value={value}
            maxLength={maxLength}
            aria-describedby={hintId}
            onChange={(e) => onChange(e.target.value)}
            {...rest}
          />
          {maxLength !== undefined ? (
            <p className="textarea-count" aria-hidden="true">
              <span className="count-now">{value.length}</span>
              <span className="count-total">/{maxLength}</span>
            </p>
          ) : null}
        </div>
      </div>
      {hint ? (
        <p id={hintId} className="form-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
