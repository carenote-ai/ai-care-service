import { cx } from "./cx.js";

export type StepperProps = {
  /** 칸 이름. 묶음과 두 버튼의 화면 읽기 이름에 씁니다. 예: "끼니 수" */
  label: string;
  /** 지금 값. 비었으면 `null`("–"로 보임) */
  value: number | null;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  /** 숫자 뒤 단위. 예: "끼", "회" */
  unit?: string;
  /** 빠진 필수 항목·추출 누락이면 빨간 테두리 */
  invalid?: boolean;
  disabled?: boolean;
  id?: string;
};

/**
 * 더하기·빼기 칸(끼니 수, 미수신 횟수). 빼기, 숫자, 더하기 순서이고 버튼은 40px 정사각형입니다(명세 05장 `CW-020`, 부록 B 330번).
 * 비어 있을 때 더하기는 1(최솟값이 더 크면 최솟값), 빼기는 최솟값이 됩니다.
 */
export function Stepper({ label, value, onChange, min = 0, max = 99, unit = "", invalid = false, disabled = false, id }: StepperProps) {
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  const minus = () => onChange(value === null ? min : clamp(value - 1));
  const plus = () => onChange(value === null ? clamp(Math.max(min, 1)) : clamp(value + 1));
  return (
    <div id={id} className={cx("cn-stepper", invalid ? "invalid" : undefined)} role="group" aria-label={label} aria-invalid={invalid || undefined}>
      <button type="button" aria-label={`${label} 줄이기`} disabled={disabled || (value !== null && value <= min)} onClick={minus}>
        −
      </button>
      <output role="status" aria-live="polite">
        {value === null ? "–" : `${value}${unit}`}
      </output>
      <button type="button" aria-label={`${label} 늘리기`} disabled={disabled || (value !== null && value >= max)} onClick={plus}>
        +
      </button>
    </div>
  );
}
