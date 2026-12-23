import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon.js";
import { cx } from "./cx.js";

export type AlertTone = "danger" | "warning" | "info" | "success";

export type AlertProps = {
  tone: AlertTone;
  title?: ReactNode;
  children?: ReactNode;
  /** 상자 아래 줄에 상자 폭만큼 놓는 버튼들(아이콘 칸까지 씀) */
  actions?: ReactNode;
  /** 앞 아이콘을 둘지. 제목만으로 뜻이 분명한 상자는 빼서 글과 버튼을 한 줄에 맞춥니다. 기본 true */
  icon?: boolean;
  /** 앞 아이콘을 톤의 기본값 대신 고릅니다. 빨간 상자인데 실패가 아닌 안내(예: 접수 성공)에 씁니다. */
  iconName?: IconName;
  className?: string;
};

/** 경고 상자. 위험은 `role="alert"`로 바로 읽힙니다. */
export function Alert({ tone, title, children, actions, icon = true, iconName, className }: AlertProps) {
  return (
    <div className={cx("cn-alert", tone, className)} role={tone === "danger" ? "alert" : "status"}>
      {icon ? <Icon name={iconName ?? (tone === "success" ? "success-fill" : tone === "info" ? "information-fill" : "error-fill")} /> : null}
      <div className="cn-alert-body">
        {title ? <strong className="cn-alert-title">{title}</strong> : null}
        {children}
      </div>
      {actions ? <div className="cn-alert-actions">{actions}</div> : null}
    </div>
  );
}
