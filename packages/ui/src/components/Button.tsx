import type { ButtonHTMLAttributes } from "react";
import { cx } from "./cx.js";

export type ButtonVariant = "primary" | "secondary" | "tertiary" | "danger";
export type ButtonSize = "xsmall" | "small" | "medium" | "large" | "xlarge";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** `danger`는 119 신고 같은 위험 버튼입니다(KRDS 버튼의 색 변수만 danger로 바꿈). */
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 칸을 꽉 채웁니다. */
  block?: boolean;
};

/** KRDS 버튼(`krds-btn`). 크기와 모서리는 KRDS 그대로입니다. */
export function Button({
  variant = "primary",
  size = "large",
  block = false,
  type = "button",
  className,
  ...rest
}: ButtonProps) {
  const kind = variant === "danger" ? "primary cn-danger" : variant;
  return (
    <button
      type={type}
      className={cx("krds-btn", kind, size, block && "cn-block", className)}
      {...rest}
    />
  );
}
