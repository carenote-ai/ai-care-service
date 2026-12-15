import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx.js";

export type ChoiceButtonsOption<V extends string> = { value: V; label: ReactNode };

export type ChoiceButtonsProps<V extends string> = {
  /** 묶음의 화면 읽기 이름. 보이는 이름은 화면이 따로 둡니다(`labelledBy`로 이으면 그 이름을 씀). */
  label: string;
  /** 보이는 이름 요소의 id. 있으면 `label` 대신 이 요소로 이름을 붙입니다. */
  labelledBy?: string;
  options: readonly ChoiceButtonsOption<V>[];
  /** 고른 값. 고르지 않았으면 `null` */
  value: V | null;
  onChange: (value: V) => void;
  /** `large`: 보이는 높이 44px(제공 형태처럼 큰 버튼). 기본 `medium` 40px */
  size?: "medium" | "large";
  /** 한 줄의 칸 수. 없으면 선택지 수(4개면 2칸씩) */
  columns?: number;
  /** 빠진 항목·추출 누락은 `danger`(빨강), 추출 "확인 필요"는 `warning`(주황) 테두리 */
  invalid?: "danger" | "warning" | false;
  disabled?: boolean;
  /** 오류 문구 요소의 id */
  describedBy?: string;
};

/**
 * 선택 버튼 묶음(안부확인 입력 `CW-020`의 항목). 회색 면 버튼이고, 고른 것은 주 색(옅은 초록 바탕 + 초록 테두리 + 초록 굵은 글자)입니다.
 * 버튼 사이 6px이라 누르는 영역은 44px 근처입니다(명세 05장 `CW-020`, 부록 B 330번).
 */
export function ChoiceButtons<V extends string>({
  label,
  labelledBy,
  options,
  value,
  onChange,
  size = "medium",
  columns,
  invalid = false,
  disabled = false,
  describedBy,
}: ChoiceButtonsProps<V>) {
  const cols = columns ?? (options.length === 4 ? 2 : options.length);
  return (
    <div
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-invalid={invalid ? true : undefined}
      aria-describedby={describedBy}
      className={cx("cn-choices", size === "large" ? "large" : undefined, invalid || undefined)}
      style={{ "--cols": String(cols) } as CSSProperties}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
