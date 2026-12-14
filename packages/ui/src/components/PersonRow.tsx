import type { LiHTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.js";

export type PersonRowProps = Omit<LiHTMLAttributes<HTMLLIElement>, "children"> & {
  name: ReactNode;
  /** 이름 옆 상태 배지 */
  badge?: ReactNode;
  /** 이름 아래 한 줄 설명 */
  sub?: ReactNode;
  /** 오른쪽 끝에 두는 동작(버튼)이나 상태(칩) */
  action?: ReactNode;
};

/** 사람 한 줄: 이름 옆에 상태 배지, 아래에 설명, 오른쪽에 동작. `<ul>` 안에 둡니다. 줄 사이에 옅은 구분선이 생깁니다. */
export function PersonRow({ name, badge, sub, action, className, ...rest }: PersonRowProps) {
  return (
    <li className={cx("cn-person-row", className)} {...rest}>
      <div className="cn-person-row-text">
        <span className="cn-person-row-name">
          {name}
          {badge}
        </span>
        {sub ? <span className="cn-person-row-sub">{sub}</span> : null}
      </div>
      {action ? <div className="cn-person-row-action">{action}</div> : null}
    </li>
  );
}
