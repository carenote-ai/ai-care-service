import { useEffect, useRef, type ReactNode } from "react";
import { AppBar } from "./AppBar.js";
import { cx } from "./cx.js";

export type AppFrameProps = {
  /** 화면 제목. 없으면 제목 줄을 그리지 않습니다(로그인 화면 등). */
  title?: ReactNode;
  onBack?: () => void;
  headerTrailing?: ReactNode;
  /** 제목 줄 아래 띠(긴급 띠, 경고 배너) */
  banner?: ReactNode;
  /** 메뉴(`TabBar`). 폭이 좁으면 아래 탭, 768px 이상이면 왼쪽 메뉴가 됩니다. */
  nav?: ReactNode;
  /** 본문을 화면 가운데에 세로로 모읍니다(로그인처럼 짧은 화면). */
  centered?: boolean;
  /** 폭 768px 이상에서 틀을 넓게 씁니다. 두 칸 배치(`SplitPane`)를 쓰는 PC 전용 배치 화면용입니다. */
  wide?: boolean;
  children: ReactNode;
};

/**
 * care-app 화면 틀. 모바일 배치를 기준으로 하고, PC에서는 같은 배치를 가운데에 놓습니다.
 * PC 전용 배치가 필요한 화면(`SW-010` 등)은 이 틀 안에서 그 화면이 따로 정합니다 (명세 01장 10, 부록 B 66번).
 */
export function AppFrame({ title, onBack, headerTrailing, banner, nav, centered = false, wide = false, children }: AppFrameProps) {
  const shell = useRef<HTMLDivElement>(null);
  // 아래 탭의 실제 높이(글자 크기에 따라 달라짐)를 `--cn-tabbar-h`로 알려 줍니다. 하단 고정 버튼 줄이 탭 바로 위에 서도록 쓰입니다.
  useEffect(() => {
    const el = shell.current;
    const bar = nav ? el?.querySelector<HTMLElement>(":scope > .cn-tabbar") : null;
    if (!el || !bar) return;
    const sync = () => el.style.setProperty("--cn-tabbar-h", `${bar.offsetHeight}px`);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [nav]);
  return (
    <div ref={shell} className={cx("cn-shell", nav ? "has-nav" : undefined, wide ? "wide" : undefined)}>
      <div className="cn-shell-main">
        {title ? <AppBar title={title} onBack={onBack} trailing={headerTrailing} /> : null}
        {banner}
        <main className={cx("cn-shell-body", centered ? "centered" : undefined)}>{children}</main>
      </div>
      {nav}
    </div>
  );
}
