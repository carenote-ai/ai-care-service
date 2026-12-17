import { cx } from "./cx.js";

export type StepListItem = {
  text: string;
  /** 그 단계의 시각. 모르면 생략합니다. */
  time?: string;
  /** `done` 끝남, `current` 지금, `todo` 아직, `warning` 경고 */
  state: "done" | "current" | "todo" | "warning";
};

export type StepListProps = {
  items: readonly StepListItem[];
  label: string;
};

/** 세로 단계 표시(명세 05장 `GD-020` 담당자 대응 현황). 내용이 바뀌면 화면 읽기에 알립니다. */
export function StepList({ items, label }: StepListProps) {
  return (
    <ol className="cn-steps" aria-label={label} aria-live="polite">
      {items.map((item) => (
        <li key={item.text} className={cx("cn-step", item.state)} aria-current={item.state === "current" ? "step" : undefined}>
          <strong>{item.text}</strong>
          {item.time ? <span>{item.time}</span> : null}
        </li>
      ))}
    </ol>
  );
}
