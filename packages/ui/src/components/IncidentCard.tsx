import type { ReactNode } from "react";
import { Button } from "./Button.js";
import { cx } from "./cx.js";

export type IncidentCardProps = {
  /** 빨강: 진행 중, 주황: 누움 확인 요청, 초록: 회복 확인 대기(명세 05장 `CW-010` 2번) */
  tone: "danger" | "warning" | "success";
  /** 사건 종류. 예: "낙상 의심" */
  title: ReactNode;
  /** 종류 옆 배지 글자. 예: "움직임 확인", "상태를 볼 수 없음". 색만으로 전하지 않고 글자를 넣습니다. */
  badge?: ReactNode;
  /** 대상자 성명 */
  name: ReactNode;
  /** 카메라 위치. 없으면 줄을 그리지 않습니다. */
  place?: ReactNode;
  /** 감지 시각 글자. 예: "14:32". 모르면 줄을 그리지 않습니다. */
  detectedAt?: ReactNode;
  /** 남은 시간 글자. 예: "0:42". 없으면 줄을 그리지 않습니다. */
  remaining?: ReactNode;
  /** `large`: 한 건일 때 화면을 채우는 카드, `compact`: 여러 건을 쌓을 때 */
  size?: "large" | "compact";
  actionLabel: string;
  onAction: () => void;
  /** 버튼의 화면 읽기 이름. 없으면 `actionLabel`입니다. */
  actionAriaLabel?: string;
};

/**
 * 사건 카드. 긴급 창(`ST-010`)과 홈(`CW-010`, `SW-010`)이 같은 부품을 씁니다(명세 05장 `ST-010`).
 * 남은 시간은 `role="timer"`라 읽는 도구가 매초 읽지 않습니다.
 */
export function IncidentCard({
  tone,
  title,
  badge,
  name,
  place,
  detectedAt,
  remaining,
  size = "large",
  actionLabel,
  onAction,
  actionAriaLabel,
}: IncidentCardProps) {
  return (
    <article className={cx("cn-incident", tone, size)} aria-label={typeof title === "string" ? `${title} ${typeof name === "string" ? name : ""}`.trim() : undefined}>
      <header className="cn-incident-head">
        <h3 className="cn-incident-title">{title}</h3>
        {badge ? <span className="cn-incident-badge">{badge}</span> : null}
      </header>
      <dl className="cn-incident-rows">
        <div className="cn-incident-row">
          <dt>대상자</dt>
          <dd className="cn-incident-name">{name}</dd>
        </div>
        {place ? (
          <div className="cn-incident-row">
            <dt>카메라</dt>
            <dd>{place}</dd>
          </div>
        ) : null}
        {detectedAt ? (
          <div className="cn-incident-row">
            <dt>감지</dt>
            <dd>{detectedAt}</dd>
          </div>
        ) : null}
        {remaining ? (
          <div className="cn-incident-row">
            <dt>남은 시간</dt>
            <dd>
              <span role="timer" className="cn-incident-remaining">
                {remaining}
              </span>
            </dd>
          </div>
        ) : null}
      </dl>
      <Button block size={size === "large" ? "large" : "medium"} onClick={onAction} aria-label={actionAriaLabel}>
        {actionLabel}
      </Button>
    </article>
  );
}
