import type { ReactNode } from "react";
import { Icon } from "./Icon.js";
import { cx } from "./cx.js";

export type AlertTone = "danger" | "warning" | "info" | "success";

export type AlertProps = {
  tone: AlertTone;
  title?: ReactNode;
  children?: ReactNode;
  className?: string;
};

/** 경고 상자. 위험은 `role="alert"`로 바로 읽힙니다. */
export function Alert({ tone, title, children, className }: AlertProps) {
  return (
    <div className={cx("cn-alert", tone, className)} role={tone === "danger" ? "alert" : "status"}>
      <Icon name={tone === "success" ? "success-fill" : tone === "info" ? "information-fill" : "error-fill"} />
      <div className="cn-alert-body">
        {title ? <strong className="cn-alert-title">{title}</strong> : null}
        {children}
      </div>
    </div>
  );
}
