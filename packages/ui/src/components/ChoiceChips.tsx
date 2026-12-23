import { useId, type CSSProperties, type ReactNode } from "react";

export type ChoiceChipsOption<V extends string> = {
  value: V;
  label: ReactNode;
};

export type ChoiceChipsProps<V extends string> = {
  /** 묶음의 이름. 눈에 보이고 화면 읽기 도구도 이 이름으로 읽습니다. */
  label: ReactNode;
  options: readonly ChoiceChipsOption<V>[];
  /** 고른 값. 아직 고르지 않았으면 `null` */
  value: V | null;
  onChange: (value: V) => void;
  disabled?: boolean;
  /** 오류 문구. 있으면 묶음 아래에 보이고 화면 읽기 도구도 묶음과 함께 읽습니다. */
  error?: ReactNode;
  /** 칩을 같은 폭으로 이 수만큼 한 줄에 놓습니다(예: 넷이면 2 → 두 줄 두 칸). 없으면 글자 폭대로 놓고 넘치면 줄을 바꿉니다. */
  columns?: number;
};

/**
 * 하나만 고르는 알약 모양 선택(KRDS 라디오 칩). 종료 수단처럼 선택지가 둘에서 넷쯤일 때 씁니다.
 * KRDS는 묶음 제목(`legend`)을 화면에서 숨기므로, 보이는 제목을 따로 두고 `radiogroup`의 이름으로 잇습니다.
 */
export function ChoiceChips<V extends string>({ label, options, value, onChange, disabled = false, error, columns }: ChoiceChipsProps<V>) {
  const groupId = useId();
  const labelId = `${groupId}-label`;
  const errorId = `${groupId}-error`;
  return (
    <div className="form-group cn-chips">
      <p id={labelId} className="cn-chips-label">
        {label}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        className={columns ? "chip-wrap cols" : "chip-wrap"}
        style={columns ? ({ "--cols": columns } as CSSProperties) : undefined}
      >
        {options.map((option) => {
          const id = `${groupId}-${option.value}`;
          return (
            <div className="krds-form-chip medium" key={option.value}>
              <input
                type="radio"
                className="radio"
                name={groupId}
                id={id}
                value={option.value}
                checked={value === option.value}
                disabled={disabled}
                onChange={() => onChange(option.value)}
              />
              <label className="krds-form-chip-outline" htmlFor={id}>
                {option.label}
              </label>
            </div>
          );
        })}
      </div>
      {error ? (
        <p id={errorId} className="form-hint-invalid">
          {error}
        </p>
      ) : null}
    </div>
  );
}
