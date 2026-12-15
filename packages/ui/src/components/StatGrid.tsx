import type { ReactNode } from "react";

export type StatGridItem = { label: string; value: ReactNode };

export type StatGridProps = {
  /** 화면 읽기 이름. 예: "특징별 측정값" */
  label: string;
  items: readonly StatGridItem[];
};

/** 이름과 값을 칸으로 나란히 보여 줍니다(3칸씩 줄바꿈). 의심 점수의 특징별 측정값(명세 05장 ST-020)이 씁니다. */
export function StatGrid({ label, items }: StatGridProps) {
  return (
    <dl className="cn-stats" aria-label={label}>
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
