import { useEffect, useRef } from "react";

export type FloatingButtonProps = {
  /** 읽기 이름. `icon`이 있으면 글자 대신 아이콘을 보이고 이 이름은 `aria-label`로만 씁니다. */
  label: string;
  onClick: () => void;
  icon?: "chat";
};

/** 말풍선 아이콘. KRDS 아이콘에 대화 모양이 없어 직접 그립니다. */
function ChatIcon() {
  return (
    <svg className="cn-fab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
      <path d="M8 10h8M8 13h5" />
    </svg>
  );
}

/** 화면 아래에 고정된 것들. 버튼은 이 위로 올라갑니다. PC의 왼쪽 메뉴(화면 높이)는 빼고 셉니다. */
const BOTTOM_BARS = ".cn-actions, .cn-shell > .cn-tabbar";

/**
 * 오른쪽 아래에 떠 있는 버튼. 아래 탭과 하단 고정 버튼 줄의 높이를 재서 그 위에 둡니다.
 * 본문이 버튼에 가리지 않는 여백은 CSS(`:has(.cn-fab)`)가 둡니다.
 */
export function FloatingButton({ label, onClick, icon }: FloatingButtonProps) {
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
    <button ref={ref} type="button" className="cn-fab" onClick={onClick} aria-label={icon ? label : undefined}>
      {icon === "chat" ? <ChatIcon /> : label}
    </button>
  );
}
