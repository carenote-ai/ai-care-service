import { useEffect, useId, useRef, type ReactNode } from "react";
import { Icon } from "./Icon.js";
import { cx } from "./cx.js";

export type ModalProps = {
  open: boolean;
  /** Esc, 닫기 버튼, 배경을 눌렀을 때 */
  onClose: () => void;
  title: ReactNode;
  /** 제목 오른쪽에 붙는 짧은 보조 글. 창의 읽기 이름에는 들어가지 않습니다. */
  titleAside?: ReactNode;
  children: ReactNode;
  /** 창 아래 버튼 줄 */
  actions?: ReactNode;
  size?: "sm" | "md" | "lg";
  /** 닫기(X) 버튼을 보일지. 기본은 보임 */
  showClose?: boolean;
  /** 닫기 버튼의 화면 읽기 이름 */
  closeLabel?: string;
  /** 화면 전체를 덮는 형태(KRDS `data-type="full"`). 긴급 창(`ST-010`)이 씁니다. */
  fullScreen?: boolean;
  /** 긴급하게 알려야 하면 `alertdialog`. 기본은 `dialog` */
  role?: "dialog" | "alertdialog";
  /** `bottom`: 화면 아래에서 올라오는 창. 조치 확인(`ST-021`)이 씁니다. 기본은 가운데 */
  placement?: "center" | "bottom";
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 열려 있는 창(나중에 연 것이 뒤). 창 위에 창이 겹치면(예: 로그아웃 확인 위의 긴급 창) 맨 위 창만 키를 받습니다. */
const openStack: object[] = [];

/**
 * 창. 모양은 KRDS `krds-modal`이고, 동작(열고 닫기, 초점 가두기, Esc, 배경 스크롤 잠금)은 직접 구현합니다.
 * KRDS JavaScript는 쓰지 않습니다.
 */
export function Modal({
  open,
  onClose,
  title,
  titleAside,
  children,
  actions,
  size,
  showClose = true,
  closeLabel = "닫기",
  fullScreen = false,
  role = "dialog",
  placement = "center",
}: ModalProps) {
  const titleId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const token = {};
    openStack.push(token);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = document.documentElement;
    root.classList.add("cn-scroll-lock");
    const content = contentRef.current;
    const first = content?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? content)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (openStack[openStack.length - 1] !== token) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !content) return;
      const items = Array.from(content.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        e.preventDefault();
        content.focus();
        return;
      }
      const head = items[0]!;
      const tail = items[items.length - 1]!;
      const active = document.activeElement;
      // 초점이 있던 요소가 사라졌으면(예: 카드가 빠짐) 창 안으로 데려옵니다.
      if (!(active instanceof Node) || !content.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? tail : head).focus();
        return;
      }
      if (e.shiftKey && (active === head || active === content)) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && active === tail) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      openStack.splice(openStack.indexOf(token), 1);
      if (openStack.length === 0) root.classList.remove("cn-scroll-lock");
      opener?.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <section
      className={cx("krds-modal shown in", placement === "bottom" && "cn-sheet")}
      role={role}
      aria-modal="true"
      aria-labelledby={titleId}
      data-type={fullScreen ? "full" : undefined}
    >
      <div className={cx("modal-dialog", size && `modal-${size}`)}>
        <div className="modal-content" ref={contentRef} tabIndex={-1}>
          <div className="modal-header">
            <h2 id={titleId} className="modal-title">
              {title}
            </h2>
            {titleAside ? <p className="modal-title-aside">{titleAside}</p> : null}
          </div>
          <div className="modal-conts">
            <div className="conts-area">{children}</div>
          </div>
          {actions ? <div className="modal-btn btn-wrap">{actions}</div> : null}
          {showClose ? (
            <button type="button" className="krds-btn medium icon btn-close" onClick={onClose}>
              <span className="sr-only">{closeLabel}</span>
              <Icon name="popup-close" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="modal-back in" onClick={onClose} aria-hidden="true" />
    </section>
  );
}
