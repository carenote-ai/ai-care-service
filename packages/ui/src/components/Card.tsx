import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.js";

export type CardProps = HTMLAttributes<HTMLElement> & {
  title?: ReactNode;
  /** 제목 요소 단계. 화면의 제목 구조에 맞춰 고릅니다. */
  titleAs?: "h2" | "h3" | "h4";
};

/** 카드. 기본 화면은 옅은 테두리와 그림자, 선명한 화면은 테두리만 보입니다. */
export function Card({ title, titleAs: Title = "h3", className, children, ...rest }: CardProps) {
  return (
    <section className={cx("cn-card", className)} {...rest}>
      {title ? <Title className="cn-card-title">{title}</Title> : null}
      {children}
    </section>
  );
}
