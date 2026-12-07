import { useId, type ReactNode } from "react";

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
};

/**
 * 하나만 고르는 알약 모양 선택(KRDS 라디오 칩). 종료 수단처럼 선택지가 둘에서 넷쯤일 때 씁니다.
 * KRDS는 묶음 제목(`legend`)을 화면에서 숨기므로, 보이는 제목을 따로 두고 `radiogroup`의 이름으로 잇습니다.
 */
export function ChoiceChips<V extends string>({ label, options, value, onChange, disabled = false }: ChoiceChipsProps<V>) {
  const groupId = useId();
  const labelId = `${groupId}-label`;
  return (
    <div className="form-group cn-chips">
      <p id={labelId} className="cn-chips-label">
        {label}
      </p>
      <div role="radiogroup" aria-labelledby={labelId} className="chip-wrap">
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
    </div>
  );
}
