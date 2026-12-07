import type { AnchorHTMLAttributes } from "react";
import type { ButtonSize, ButtonVariant } from "./Button.js";
import { cx } from "./cx.js";

export type ButtonLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  /** 이동할 주소. 전화 걸기는 `tel:번호` */
  href: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 칸을 꽉 채웁니다. */
  block?: boolean;
};

/** 버튼 모양의 링크(`tel:` 전화 걸기 등). 모양은 `Button`과 같습니다. */
export function ButtonLink({ variant = "primary", size = "large", block = false, className, ...rest }: ButtonLinkProps) {
  const kind = variant === "danger" ? "primary cn-danger" : variant;
  return <a className={cx("krds-btn", kind, size, block && "cn-block", className)} {...rest} />;
}
