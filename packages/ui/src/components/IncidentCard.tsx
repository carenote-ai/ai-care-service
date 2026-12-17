import type { ReactNode } from "react";
import { CountRing, shortTime, type CountRingIconName } from "./CountRing.js";
import { cx } from "./cx.js";

export type IncidentCardProps = {
  /** 빨강: 진행 중, 주황: 누움 확인 요청, 초록: 회복 확인 대기, 회색(`info`): 대응 중(명세 05장 `CW-010` 2번) */
  tone: "danger" | "warning" | "success" | "info";
  /** 사건 종류. 예: "낙상 의심" */
  title: ReactNode;
  /** 종류 옆 배지 글자. 예: "움직임 확인", "상태를 볼 수 없음". 색만으로 전하지 않고 글자를 넣습니다. */
  badge?: ReactNode;
  /** 대상자 성명 */
  name: ReactNode;
  /** 카메라 위치. 없으면 쓰지 않습니다(보호자 창). */
  place?: ReactNode;
  /** 감지 시각 글자. 예: "14:32". 모르면 쓰지 않습니다. */
  detectedAt?: ReactNode;
  /** 남은 시간 글자 `m:ss`. 예: "0:42". 없으면 시간 줄 대신 `note`를 씁니다. */
  remaining?: ReactNode;
  /** 남은 시간 글자 앞부분. 예: "조치까지", "119까지" */
  remainingLabel?: ReactNode;
  /** 남은 시간 아래 한 줄: 시간이 지나면 일어날 일. 예: "지나면 2차 담당자에게 알립니다" */
  after?: ReactNode;
  /** 남은 비율(0~1). 고리가 줄어듭니다. 없으면 옅은 고리만 그립니다. */
  ratio?: number;
  /** 남은 초. 작은 카드의 고리 안 숫자를 만듭니다. 없으면 아이콘을 그립니다. */
  remainingSeconds?: number;
  /** 고리 안 아이콘. 기본은 한 건 화면이 느낌표, 회복 확인 대기가 물결입니다. */
  icon?: CountRingIconName;
  /** 한 건 화면 맨 위 한 줄. 예: "즉시 확인이 필요합니다" */
  pill?: ReactNode;
  /** 한 건 화면에서 남은 시간이 없을 때 시간 줄 자리에 쓰는 안내와 보조 글자 */
  note?: ReactNode;
  noteHint?: ReactNode;
  /** 서버가 준 알림 본문(고정 템플릿 문구, `GET /notifications/{id}`). 있으면 카드 아래쪽에 한 줄로 보입니다. */
  message?: ReactNode;
  /** `large`: 한 건일 때 화면을 채우는 카드, `compact`: 여러 건을 쌓을 때 */
  size?: "large" | "compact";
  actionLabel: string;
  onAction: () => void;
  /** 버튼의 화면 읽기 이름. 없으면 `actionLabel`입니다. */
  actionAriaLabel?: string;
};

/**
 * 사건 카드. 긴급 창(`ST-010`)과 홈(`CW-010`, `SW-010`)이 같은 부품을 씁니다(명세 05장 `ST-010`).
 * 한 건이면 통화 화면처럼 위에 종류·이름, 가운데 남은 시간 고리, 아래에 큰 버튼입니다.
 * 여러 건이면 왼쪽 고리(안에 남은 시간)·종류·이름·버튼으로 두 줄을 쌓습니다.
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
  remainingLabel,
  after,
  ratio,
  remainingSeconds,
  icon,
  pill,
  note,
  noteHint,
  message,
  size = "large",
  actionLabel,
  onAction,
  actionAriaLabel,
}: IncidentCardProps) {
  const label = typeof title === "string" ? `${title} ${typeof name === "string" ? name : ""}`.trim() : undefined;
  const hasTimer = remaining !== undefined && remaining !== null && remaining !== "";

  if (size === "compact") {
    const ring = (
      <CountRing size={48} ratio={hasTimer ? ratio : undefined} text={hasTimer && remainingSeconds !== undefined ? shortTime(remainingSeconds) : undefined} icon={icon ?? "wave"} />
    );
    return (
      <article className={cx("cn-alertcard compact", `cn-tone-${tone}`)} aria-label={label}>
        {hasTimer ? (
          // 읽는 도구에는 "조치까지 0:16"처럼 뜻을 붙여 읽어 줍니다(119까지도 여기서 전함).
          <span role="timer" aria-label={`${typeof remainingLabel === "string" ? remainingLabel : "남은 시간"} ${typeof remaining === "string" ? remaining : ""}`.trim()}>
            {ring}
          </span>
        ) : (
          ring
        )}
        <div className="cn-alertcard-who">
          <h3 className="cn-alertcard-title">
            {title}
            {badge ? <span className="cn-alertcard-state">{badge}</span> : null}
          </h3>
          <span className="cn-alertcard-meta">
            <span>{name}</span> 님{place ? <> · <span>{place}</span></> : null}
            {detectedAt ? <> · <span>{detectedAt}</span></> : null}
          </span>
          {message ? <p className="cn-alertcard-msg">{message}</p> : null}
        </div>
        <button type="button" className="cn-alertcard-go" aria-label={actionAriaLabel} onClick={onAction}>
          {actionLabel}
        </button>
      </article>
    );
  }

  return (
    <article className={cx("cn-alertcard large", `cn-tone-${tone}`)} aria-label={label}>
      {pill || badge ? <span className="cn-alertcard-pill">{pill ?? badge}</span> : null}
      <h3 className="cn-alertcard-title">{title}</h3>
      <p className="cn-alertcard-name">
        <span>{name}</span> 님
      </p>
      {place || detectedAt ? (
        <p className="cn-alertcard-meta">
          {place ? <><span>{place}</span> 카메라</> : null}
          {place && detectedAt ? " · " : null}
          {detectedAt ? <><span>{detectedAt}</span> 감지</> : null}
        </p>
      ) : null}
      <span className="cn-alertcard-mark">
        <CountRing size={128} filled icon={icon ?? (tone === "success" ? "wave" : "alert")} ratio={hasTimer ? ratio : undefined} />
      </span>
      <div className="cn-alertcard-box">
        {hasTimer ? (
          <>
            {remainingLabel ? <span className="cn-alertcard-label">{remainingLabel}</span> : null}
            <span role="timer" className="cn-alertcard-time">
              {remaining}
            </span>
            {after ? <span className="cn-alertcard-after">{after}</span> : null}
          </>
        ) : note ? (
          <p className="cn-alertcard-note">
            {note}
            {noteHint ? <small>{noteHint}</small> : null}
          </p>
        ) : null}
      </div>
      {message ? <p className="cn-alertcard-msg">{message}</p> : null}
      <button type="button" className="cn-alertcard-go" aria-label={actionAriaLabel} onClick={onAction}>
        {actionLabel}
      </button>
    </article>
  );
}
