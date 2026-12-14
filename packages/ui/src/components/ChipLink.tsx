import type { ComponentPropsWithoutRef, ElementType } from "react";
import { cx } from "./cx.js";

export type ChipLinkProps<C extends ElementType = "a"> = {
  /** 링크로 쓸 부품. 앱 안 이동은 라우터의 `Link`를 넘깁니다. 기본은 `<a>` */
  as?: C;
  className?: string;
} & Omit<ComponentPropsWithoutRef<C>, "as" | "className">;

/** 알약 모양의 작은 링크(`cn-chip-link`). 로그인 화면의 가입 링크처럼 보조 이동에 씁니다. 여러 개를 한 줄에 두면 너비를 똑같이 나눕니다. */
export function ChipLink<C extends ElementType = "a">({ as, className, ...rest }: ChipLinkProps<C>) {
  const Tag: ElementType = as ?? "a";
  return <Tag className={cx("krds-btn tertiary small cn-chip-link", className)} {...rest} />;
}
