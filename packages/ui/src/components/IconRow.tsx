import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon.js";

export type IconRowProps = {
  title: ReactNode;
  sub?: ReactNode;
  /** 왼쪽 동그라미 아이콘 */
  leading?: IconName;
  /** 오른쪽 동그라미 아이콘(전화 등). 없으면 화살표를 둡니다. */
  trailing?: IconName;
};

/** 링크 안에 넣는 한 줄: (아이콘) 제목·보조 글 (아이콘). 누르는 요소(`a`, 라우터 `Link`)는 쓰는 쪽이 감쌉니다. */
export function IconRow({ title, sub, leading, trailing }: IconRowProps) {
  return (
    <span className="cn-iconrow">
      {leading ? (
        <span className="cn-circle info">
          <Icon name={leading} />
        </span>
      ) : null}
      <span className="cn-iconrow-text">
        <strong>{title}</strong>
        {sub ? <span className="cn-iconrow-sub">{sub}</span> : null}
      </span>
      {trailing ? (
        <span className="cn-circle call">
          <Icon name={trailing} />
        </span>
      ) : (
        <Icon name="angle" className="cn-chevron" />
      )}
    </span>
  );
}
