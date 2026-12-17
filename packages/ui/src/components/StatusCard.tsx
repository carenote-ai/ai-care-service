import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";
import { cx } from "./cx.js";
import { StatusBadge, type StatusLevel } from "./StatusBadge.js";

export type StatusCardProps<C extends ElementType = "a"> = {
  /** 이름을 감싸는 링크 부품. 앱 안 이동은 라우터의 `Link`를 넘깁니다. 기본은 `<a>`. 카드 전체를 누르면 이 링크로 갑니다. */
  as?: C;
  /** 상태 색. 위험 빨강, 주의 주황, 정상 파랑(명세 01장 10, F-MON-01). 색만으로 전하지 않도록 글자 배지도 함께 보입니다. */
  level: StatusLevel;
  /** 대상자 성명 */
  name: ReactNode;
  /** 글자 줄 아래 배지 줄(상태를 볼 수 없음, 기기 끊김 등) */
  badges?: ReactNode;
  /** 이름 아래 작은 글자 줄들(최근 활동, 오늘 안부확인, 기기 상태). 한 줄에서 넘치면 말줄임표로 자릅니다. */
  lines?: readonly ReactNode[];
  /** 카드 아래 버튼(진행 중 사건). 카드 링크보다 위에 놓여 따로 누릅니다. */
  action?: ReactNode;
  className?: string;
} & Omit<ComponentPropsWithoutRef<C>, "as" | "className" | "children">;

/**
 * 대상자 상태 카드: 사회복지사 대시보드(`SW-010`)의 카드 그리드 한 칸. 한 화면에 20장 이상 보이도록 작게 만듭니다.
 * 이름이 링크이고 카드 전체가 그 링크의 누르는 자리입니다. `action`은 링크와 겹치지 않게 따로 누릅니다.
 */
export function StatusCard<C extends ElementType = "a">({ as, level, name, badges, lines = [], action, className, ...rest }: StatusCardProps<C>) {
  const Tag: ElementType = as ?? "a";
  return (
    <article className={cx("cn-status-card", level.toLowerCase(), className)}>
      <div className="cn-status-card-head">
        <Tag className="cn-status-card-name" {...rest}>
          {name}
        </Tag>
        <StatusBadge level={level} />
      </div>
      {lines.map((line, index) => (
        <p key={index} className="cn-status-card-line">
          {line}
        </p>
      ))}
      {badges ? <div className="cn-status-card-badges">{badges}</div> : null}
      {action ? <div className="cn-status-card-action">{action}</div> : null}
    </article>
  );
}

export type CardGridProps = {
  /** 목록 이름(화면 읽기) */
  label: string;
  children: ReactNode;
};

/** 카드 그리드: 모바일은 한 줄에 2장, 폭 768px 이상은 카드 최소 폭으로 채웁니다(1280px에서 5~6장, 명세 05장 `SW-010`). */
export function CardGrid({ label, children }: CardGridProps) {
  return (
    <ul className="cn-card-grid" aria-label={label}>
      {children}
    </ul>
  );
}
