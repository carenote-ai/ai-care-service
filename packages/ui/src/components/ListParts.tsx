import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";
import type { CountRingTone } from "./CountRing.js";
import { cx } from "./cx.js";
import { Icon } from "./Icon.js";

export type ListGroupProps = {
  title: ReactNode;
  /** 제목 옆 건수("n건") */
  count?: number;
  children: ReactNode;
};

/** 목록 묶음: "진행 중 2"처럼 제목과 건수를 두고 줄을 모읍니다. */
export function ListGroup({ title, count, children }: ListGroupProps) {
  return (
    <section className="cn-listgroup">
      <h2 className="cn-listgroup-title">
        {title}
        {count !== undefined ? (
          <>
            {" "}
            <small>{count}건</small>
          </>
        ) : null}
      </h2>
      {children}
    </section>
  );
}

export type ListCardProps = { children: ReactNode; label?: string };

/** 지난 사건처럼 줄이 많은 묶음을 흰 카드 한 장에 담습니다. 자식은 `<li><ListRow/></li>`입니다. */
export function ListCard({ children, label }: ListCardProps) {
  return (
    <ul className="cn-listcard" aria-label={label}>
      {children}
    </ul>
  );
}

export type ListRowProps<C extends ElementType = "a"> = {
  /** 줄을 링크로 그릴 부품. 앱 안 이동은 라우터의 `Link`를 넘깁니다. 기본은 `<a>` */
  as?: C;
  /** `now`: 진행 중·대응 중(줄 하나가 카드 한 장, 왼쪽에 고리), `past`: 카드 안의 한 줄 */
  variant?: "now" | "past";
  /** 상태 색(`state` 글자 색). `now` 줄에서 씁니다. */
  tone?: CountRingTone;
  /** 왼쪽 표시(남은 시간 `CountRing`). `now`에서만 보입니다. */
  leading?: ReactNode;
  name: ReactNode;
  /** 이름 옆 배지들 */
  chips?: ReactNode;
  /** 배지를 이름 줄 아래 줄로 내립니다. 이름과 오른쪽 결과가 한 줄에 남습니다(사건 목록). */
  chipsBelow?: boolean;
  /** 상태 글자. 예: "1차 알림 중" */
  state?: ReactNode;
  /** 보조 줄. 예: "14:32 · 거실" */
  meta?: ReactNode;
  /** 오른쪽 결과 글자. 아직 입력하지 않았으면 `resultTodo`로 옅게 보입니다. */
  result?: ReactNode;
  resultTodo?: boolean;
  className?: string;
} & Omit<ComponentPropsWithoutRef<C>, "as" | "className" | "children">;

/** 사건 목록의 줄(명세 05장 ST-030). 줄 전체가 링크입니다. 화살표(›)는 쓰지 않습니다. */
export function ListRow<C extends ElementType = "a">({
  as,
  variant = "past",
  tone,
  leading,
  name,
  chips,
  chipsBelow = false,
  state,
  meta,
  result,
  resultTodo = false,
  className,
  ...rest
}: ListRowProps<C>) {
  const Tag: ElementType = as ?? "a";
  const text = (
    <>
      <span className="cn-listrow-head">
        <strong className="cn-listrow-name">{name}</strong>
        {chipsBelow ? null : chips}
        {result ? <span className={cx("cn-listrow-result", resultTodo && "todo")}>{result}</span> : null}
      </span>
      {chipsBelow && chips ? <span className="cn-listrow-chips">{chips}</span> : null}
      {state ? <span className="cn-listrow-state">{state}</span> : null}
      {meta ? <span className="cn-listrow-meta">{meta}</span> : null}
    </>
  );
  return (
    <Tag className={cx("cn-listrow", variant, tone && `cn-tone-${tone}`, className)} {...rest}>
      {variant === "now" ? leading : null}
      {variant === "now" ? <span className="cn-listrow-text">{text}</span> : text}
    </Tag>
  );
}

export type MoreButtonProps = { children: ReactNode; onClick: () => void; disabled?: boolean };

/** "20건 더 보기" 버튼 */
export function MoreButton({ children, onClick, disabled = false }: MoreButtonProps) {
  return (
    <button type="button" className="cn-more" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

export type RowLinkProps<C extends ElementType = "a"> = {
  /** 줄을 그릴 부품. 앱 안 이동은 라우터의 `Link`, 누르면 창이 열리는 줄은 `"button"`을 넘깁니다. 기본은 `<a>` */
  as?: C;
  /** 줄 제목(성명, 날짜 등). 글자 크기·굵기는 목록 줄 공통 값(`--cn-row-*`)입니다. */
  title: ReactNode;
  /** 제목 앞에 붙는 것. 예: "읽지 않음" 배지 */
  titleLead?: ReactNode;
  /** 제목 아래 배지 줄 */
  chips?: ReactNode;
  /** 보조 줄(작은 회색 글자). 예: 날짜, 지역 */
  meta?: ReactNode;
  /** 그 밖의 줄(본문 등) */
  children?: ReactNode;
  className?: string;
} & Omit<ComponentPropsWithoutRef<C>, "as" | "className" | "children" | "title">;

/**
 * 카드 안 목록의 한 줄: 제목 + 오른쪽 화살표, 아래에 배지 줄과 보조 줄. 줄 전체가 링크(또는 버튼)입니다.
 * 생활지원사·사회복지사·보호자 화면의 목록(보고서, 대상자, 보완 요청, 알림함 등)이 같은 모양을 쓰도록 모았습니다.
 * `<li>` 안에 넣고, 줄 사이 선은 `<li>`가 그립니다.
 */
export function RowLink<C extends ElementType = "a">({ as, title, titleLead, chips, meta, children, className, ...rest }: RowLinkProps<C>) {
  const Tag: ElementType = as ?? "a";
  return (
    <Tag className={cx("cn-rowlink", className)} {...rest}>
      <span className="cn-rowlink-head">
        <span className="cn-rowlink-titlewrap">
          {titleLead}
          <strong className="cn-rowlink-title">{title}</strong>
        </span>
        <Icon name="angle" className="cn-chevron" />
      </span>
      {chips ? <span className="cn-rowlink-chips">{chips}</span> : null}
      {meta ? <span className="cn-rowlink-meta">{meta}</span> : null}
      {children}
    </Tag>
  );
}
