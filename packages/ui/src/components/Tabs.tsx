import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from "react";

export type TabsItem<K extends string> = {
  key: K;
  label: string;
  /** 이 탭을 골랐을 때 보이는 내용 */
  content: ReactNode;
};

export type TabsProps<K extends string> = {
  items: ReadonlyArray<TabsItem<K>>;
  current: K;
  onSelect: (key: K) => void;
  /** 탭 묶음의 화면 읽기 이름 */
  label: string;
  /** 참이면 탭이 많을 때 줄을 바꾸지 않고 옆으로 밉니다. */
  scrollable?: boolean;
};

/**
 * 한 화면 안의 내용 탭(KRDS `krds-tab-area`). 화면을 옮기는 아래 메뉴(`TabBar`)와 다릅니다.
 * 동작(고르기, 왼쪽·오른쪽 화살표로 옮기기)은 직접 구현하고 KRDS JavaScript는 쓰지 않습니다.
 */
export function Tabs<K extends string>({ items, current, onSelect, label, scrollable = false }: TabsProps<K>) {
  const baseId = useId();
  const buttons = useRef(new Map<K, HTMLButtonElement>());
  const tabId = (key: K) => `${baseId}-tab-${key}`;
  const panelId = (key: K) => `${baseId}-panel-${key}`;

  // 옆으로 미는 줄에서 고른 탭이 화면 밖이면 보이게 옮깁니다(주소의 `?tab=`으로 바로 들어온 경우).
  useEffect(() => {
    if (scrollable) buttons.current.get(current)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [scrollable, current]);

  function onKeyDown(event: KeyboardEvent, index: number) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = items[(index + step + items.length) % items.length]!;
    onSelect(next.key);
    buttons.current.get(next.key)?.focus();
  }

  return (
    <div className={["krds-tab-area cn-tabs", scrollable ? "scrollable" : "", items.length > 3 ? "many" : ""].filter(Boolean).join(" ")}>
      <div className="tab line full">
        <ul role="tablist" aria-label={label}>
          {items.map((item, index) => {
            const selected = item.key === current;
            return (
              <li key={item.key} role="presentation" className={selected ? "active" : undefined}>
                <button
                  ref={(el) => {
                    if (el) buttons.current.set(item.key, el);
                    else buttons.current.delete(item.key);
                  }}
                  type="button"
                  role="tab"
                  id={tabId(item.key)}
                  aria-selected={selected}
                  // 선택된 탭의 패널만 그리므로, 없는 패널을 가리키지 않게 선택된 탭에만 연결합니다.
                  aria-controls={selected ? panelId(item.key) : undefined}
                  tabIndex={selected ? 0 : -1}
                  className="btn-tab"
                  onClick={() => onSelect(item.key)}
                  onKeyDown={(e) => onKeyDown(e, index)}
                >
                  {item.label}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {items.map((item) =>
        item.key === current ? (
          <section key={item.key} id={panelId(item.key)} role="tabpanel" aria-labelledby={tabId(item.key)} className="tab-conts active" tabIndex={0}>
            {item.content}
          </section>
        ) : null,
      )}
    </div>
  );
}
