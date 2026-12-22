import { Badge } from "./Badge.js";
import { Icon, type IconName } from "./Icon.js";

export type TabItem<K extends string> = {
  key: K;
  label: string;
  icon: IconName;
  /** 글자 옆에 빨간 건수를 붙입니다(예: 읽지 않은 알림). `count`가 0이면 붙이지 않습니다. `label`은 화면 읽기용 설명("읽지 않은 알림 3건")입니다. */
  badge?: { count: number; label: string };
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
          aria-label={item.badge && item.badge.count > 0 ? `${item.label}, ${item.badge.label}` : undefined}
          onClick={() => onSelect(item.key)}
        >
          {/* 읽지 않은 건수는 아이콘 오른쪽 위에 겹쳐 둡니다. */}
          <span className="cn-tab-icon">
            <Icon name={item.icon} />
            {item.badge && item.badge.count > 0 ? (
              <Badge tone="danger" appearance="solid" className="cn-tab-badge">
                {item.badge.count > 99 ? "99+" : item.badge.count}
              </Badge>
            ) : null}
          </span>
          <span className="cn-tab-label">{item.label}</span>
        </button>
      ))}
    </nav>
  );
}
