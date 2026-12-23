import { cx } from "./cx.js";

/**
 * 앱에서 쓰는 KRDS 아이콘 이름(`ico-` 뒤 부분).
 * KRDS에 없는 모양은 따로 그리지 않고 비슷한 KRDS 아이콘으로 대신합니다(문서 11-12 3번).
 * 쓰는 아이콘이 늘면 여기에 더합니다.
 */
export type IconName =
  | "bread-home"
  | "calendar"
  | "tooltip"
  | "my"
  | "angle"
  | "error-fill"
  | "success-fill"
  | "information-fill"
  | "popup-close"
  | "call"
  | "call-fill"
  | "bell"
  | "chart"
  | "sch"
  | "refresh"
  | "edit"
  | "logout"
  | "setting"
  | "file"
  | "pw-visible"
  | "pw-visible-on"
  | "urgent-danger"
  | "complete-fill";

export type IconProps = {
  name: IconName;
  /** 화면 읽기 프로그램에 읽힐 이름. 없으면 꾸밈 아이콘으로 숨깁니다. */
  label?: string;
  className?: string;
};

/** KRDS 아이콘(`svg-icon ico-*`). 색은 글자색을 따릅니다. */
export function Icon({ name, label, className }: IconProps) {
  return (
    <i
      className={cx("svg-icon", `ico-${name}`, className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
