import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx.js";

export type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> & {
  /** 체크 상자 옆 글. 눌러도 체크가 바뀝니다. */
  label: ReactNode;
  /** 글 아래 부가 설명(KRDS `krds-form-check-cnt`) */
  description?: ReactNode;
  /** 오류 문구. 있으면 아래에 보이고 화면 읽기 도구도 체크 상자와 함께 읽습니다. */
  error?: ReactNode;
};

/** KRDS 체크 상자(`krds-form-check`). 약관 동의처럼 하나씩 켜고 끄는 항목에 씁니다. */
export function Checkbox({ label, description, error, id, className, ...rest }: CheckboxProps) {
  const autoId = useId();
  const inputId = id ?? `cn-check-${autoId}`;
  const descriptionId = description ? `${inputId}-desc` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [errorId, descriptionId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cx("form-group cn-check", className)}>
      <div className="krds-form-check">
        <input id={inputId} type="checkbox" aria-invalid={error ? true : undefined} aria-describedby={describedBy} {...rest} />
        <label htmlFor={inputId}>{label}</label>
        {description ? (
          <div className="krds-form-check-cnt">
            <p id={descriptionId} className="krds-form-check-p">
              {description}
            </p>
          </div>
        ) : null}
      </div>
      {error ? (
        <p id={errorId} className="form-hint-invalid">
          {error}
        </p>
      ) : null}
    </div>
  );
}
