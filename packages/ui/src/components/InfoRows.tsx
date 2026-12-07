import type { ReactNode } from "react";

export type InfoRow = {
  label: ReactNode;
  value: ReactNode;
};

export type InfoRowsProps = {
  rows: readonly InfoRow[];
  /** 읽는 도구가 목록 이름으로 읽습니다. */
  label?: string;
};

/** 이름과 값을 한 줄씩 보이는 목록(대상자 요약 등). `IncidentCard`의 줄과 같은 모양입니다. */
export function InfoRows({ rows, label }: InfoRowsProps) {
  return (
    <dl className="cn-info" aria-label={label}>
      {rows.map((row, i) => (
        <div className="cn-info-row" key={i}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}
