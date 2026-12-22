import type { ReactNode } from "react";

export type StatGridItem = {
  label: string;
  value: ReactNode;
  /** 값 뒤 단위(예: "건", "초"). 값보다 작은 회색 글자로 보입니다(12/22 사용자 지적: 단위가 값과 같은 크기). */
  unit?: string;
};

export type StatGridProps = {
  /** 화면 읽기 이름. 예: "특징별 측정값" */
  label: string;
  items: readonly StatGridItem[];
};

/**
 * 이름과 값을 칸으로 나란히 보여 줍니다(3칸씩 줄바꿈). 의심 점수의 특징별 측정값(명세 05장 ST-020)과 통계(SW-040)가 같은 글자 크기 위계로 씁니다:
 * 이름 13px 회색, 값 16px/600, 단위 13px 회색.
 */
export function StatGrid({ label, items }: StatGridProps) {
  return (
    <dl className="cn-stats" aria-label={label}>
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>
            {item.value}
            {item.unit ? (
              <>
                {" "}
                <small className="cn-stats-unit">{item.unit}</small>
              </>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}
