import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";
import { cx } from "./cx.js";
import { Icon } from "./Icon.js";

export type StatTileProps<C extends ElementType = "a"> = {
  /** 링크로 쓸 부품. 앱 안 이동은 라우터의 `Link`를 넘깁니다. 기본은 `<a>` */
  as?: C;
  /** 무엇의 숫자인지 (예: "보완 요청") */
  label: ReactNode;
  count: number;
  /** 숫자 뒤 단위. 기본 "건" */
  unit?: string;
  className?: string;
} & Omit<ComponentPropsWithoutRef<C>, "as" | "className" | "children">;

/** 숫자 타일: 할 일 건수처럼 숫자 하나를 크게 보이고, 누르면 그 목록으로 갑니다. 두 칸 격자에 나란히 둡니다. */
export function StatTile<C extends ElementType = "a">({ as, label, count, unit = "건", className, ...rest }: StatTileProps<C>) {
  const Tag: ElementType = as ?? "a";
  return (
    <Tag className={cx("cn-stat-tile", className)} {...rest}>
      <span className="cn-stat-tile-label">
        {label}
        <Icon name="angle" className="cn-chevron" />
      </span>
      <span className="cn-stat-tile-count">
        {count}
        <small>{unit}</small>
      </span>
    </Tag>
  );
}
