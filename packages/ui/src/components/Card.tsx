import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.js";

export type CardProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title?: ReactNode;
  /** 제목 요소 단계. 화면의 제목 구조에 맞춰 고릅니다. */
  titleAs?: "h2" | "h3" | "h4";
  /** 제목 줄 오른쪽 위에 붙는 짧은 보조 정보(예: 날짜). 제목이 없으면 그 줄에 혼자 오른쪽에 붙습니다. */
  aside?: ReactNode;
};

/** 카드. 기본 화면은 옅은 테두리와 그림자, 선명한 화면은 테두리만 보입니다. */
export function Card({ title, titleAs: Title = "h3", aside, className, children, ...rest }: CardProps) {
  const heading = title ? <Title className="cn-card-title">{title}</Title> : null;
  return (
    <section className={cx("cn-card", className)} {...rest}>
      {aside ? (
        <div className="cn-card-head">
          {heading}
          <span className="cn-card-aside">{aside}</span>
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}
