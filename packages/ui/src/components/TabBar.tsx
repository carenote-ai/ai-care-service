import { Icon, type IconName } from "./Icon.js";

export type TabItem<K extends string> = {
  key: K;
  label: string;
  icon: IconName;
};

export type TabBarProps<K extends string> = {
  items: ReadonlyArray<TabItem<K>>;
  current: K;
  onSelect: (key: K) => void;
  /** 탭 묶음의 화면 읽기 이름 */
  label?: string;
};

/** 아래 탭. 아이콘(KRDS)을 글자 위에 둡니다(문서 11-9). */
export function TabBar<K extends string>({ items, current, onSelect, label = "주 메뉴" }: TabBarProps<K>) {
  return (
    <nav className="cn-tabbar" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className="cn-tab"
          aria-current={item.key === current ? "page" : undefined}
          onClick={() => onSelect(item.key)}
        >
          <Icon name={item.icon} />
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  );
}
