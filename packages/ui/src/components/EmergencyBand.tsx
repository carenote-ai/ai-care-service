import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Icon } from "./Icon.js";

export type EmergencyBandProps = {
  children: ReactNode;
  /** 있으면 띠 전체가 버튼입니다(예: 진행 중 사건으로 이동). */
  onClick?: () => void;
  /** 스크롤해도 화면 맨 위에 붙어 있게 합니다(어느 화면에서나 남겨 두는 띠). */
  sticky?: boolean;
};

/** 긴급 띠. 화면 맨 위에 붙는 빨간 띠입니다. */
export function EmergencyBand({ children, onClick, sticky = false }: EmergencyBandProps) {
  const ref = useRef<HTMLElement | null>(null);
  const setRef = (node: HTMLElement | null) => {
    ref.current = node;
  };
  // 붙어 있는 띠의 높이를 `--cn-band-h`로 알려, 화면 제목 줄과 왼쪽 메뉴가 띠 아래에 붙게 합니다(components.css).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!sticky || !el) return;
    const root = document.documentElement;
    const apply = () => root.style.setProperty("--cn-band-h", `${el.offsetHeight}px`);
    apply();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.style.removeProperty("--cn-band-h");
    };
  }, [sticky]);
  const className = sticky ? "cn-band sticky" : "cn-band";
  const body = (
    <>
      <span>{children}</span>
      {onClick ? <Icon name="angle" /> : null}
    </>
  );
  if (onClick) {
    return (
      <button ref={setRef} type="button" className={className} onClick={onClick}>
        {body}
      </button>
    );
  }
  return (
    <div ref={setRef} className={className} role="alert">
      {body}
    </div>
  );
}
