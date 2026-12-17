import { useEffect, useRef } from "react";

export type FloatingButtonProps = {
  label: string;
  onClick: () => void;
};

/** 화면 아래에 고정된 것들. 버튼은 이 위로 올라갑니다. PC의 왼쪽 메뉴(화면 높이)는 빼고 셉니다. */
const BOTTOM_BARS = ".cn-actions, .cn-shell > .cn-tabbar";

/**
 * 오른쪽 아래에 떠 있는 버튼. 아래 탭과 하단 고정 버튼 줄의 높이를 재서 그 위에 둡니다.
 * 본문이 버튼에 가리지 않는 여백은 CSS(`:has(.cn-fab)`)가 둡니다.
 */
export function FloatingButton({ label, onClick }: FloatingButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const place = () => {
      let lift = 0;
      for (const bar of document.querySelectorAll(BOTTOM_BARS)) {
        const rect = bar.getBoundingClientRect();
        if (rect.height > 0 && rect.height < window.innerHeight / 2) lift = Math.max(lift, window.innerHeight - rect.top);
      }
      ref.current?.style.setProperty("--cn-fab-lift", `${lift}px`);
    };
    place();
    // 화면이 바뀌거나 내용이 늘면 고정 줄의 위치가 달라집니다.
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, []);
  return (
    <button ref={ref} type="button" className="cn-fab" onClick={onClick}>
      {label}
    </button>
  );
}
