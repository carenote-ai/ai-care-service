import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx.js";

export type TextInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
  label: ReactNode;
  /** 입력란 아래 도움말 */
  hint?: ReactNode;
  /** 오류 문구. 있으면 입력란을 오류 상태로 보입니다. */
  error?: ReactNode;
  size?: "small" | "medium" | "large";
  /** 입력 칸과 같은 자리에 겹쳐 놓는 요소(예: 비밀번호 보기 버튼) */
  trailing?: ReactNode;
  /** 오류 문구 자리. `label`이면 레이블 오른쪽에 띄워, 오류가 떠도 아래 화면이 밀리지 않습니다. 기본은 입력란 아래. */
  errorPlacement?: "below" | "label";
};

/** KRDS 글자 입력(`form-group` + `krds-input`). 레이블과 도움말을 포함합니다. */
export function TextInput({ label, hint, error, size, trailing, errorPlacement = "below", id, className, ...rest }: TextInputProps) {
  const autoId = useId();
  const inputId = id ?? `cn-input-${autoId}`;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  const errorAtLabel = errorPlacement === "label";
  return (
    <div className={cx("form-group", className)}>
      <div className={cx("form-tit", errorAtLabel && "cn-tit-row")}>
        <label htmlFor={inputId}>{label}</label>
        {error && errorAtLabel ? (
          <p id={errorId} className="cn-label-error">
            {error}
          </p>
        ) : null}
      </div>
      <div className={cx("form-conts", error ? "is-error" : undefined)}>
        <input
          id={inputId}
          type="text"
          className={cx("krds-input", size)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          {...rest}
        />
        {trailing}
      </div>
      {error && !errorAtLabel ? (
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
