import { Button, ListState } from "@ai-care/ui";
import type { ReactNode } from "react";
import type { PagedList } from "./usePagedList.js";
import { Forbidden } from "../../components/Forbidden.js";

export interface PagedTableProps<T> {
  list: PagedList<T>;
  /** 표의 화면 읽기 이름 */
  caption: string;
  columns: readonly string[];
  renderRow: (item: T) => ReactNode;
  emptyMessage: string;
  errorMessage: string;
  onReload: () => void;
  onMore: () => void;
  /** 마지막 열이 줄마다 있는 버튼이면 켭니다. 표를 옆으로 밀어도 그 열은 오른쪽에 붙어 있습니다. */
  pinLast?: boolean;
}

/** 커서 목록 표의 공통 틀: 불러오는 중·못 불러옴·권한 없음·빈 목록·표·더 보기(`AD-060`~`AD-062`). 줄은 화면이 그립니다. */
export function PagedTable<T>({ list, caption, columns, renderRow, emptyMessage, errorMessage, onReload, onMore, pinLast = false }: PagedTableProps<T>) {
  if (list.kind === "loading") return <ListState state="loading" />;
  if (list.kind === "error") return <ListState state="error" errorMessage={errorMessage} onRetry={onReload} />;
  if (list.kind === "forbidden") return <Forbidden onHome={onReload} />;
  if (list.items.length === 0 && !list.nextCursor) {
    // "새로 고침"은 이 표를 쓰는 화면의 제목 줄에 있습니다. 같은 버튼을 두 번 두지 않습니다.
    return <ListState state="empty" emptyMessage={emptyMessage} />;
  }
  return (
    <div className="flex flex-col gap-4">
      {list.items.length > 0 ? (
        <div className="cn-admin-scroll">
          <table className={pinLast ? "cn-admin-table cn-admin-pin" : "cn-admin-table"}>
            <caption className="sr-only">{caption}</caption>
            <thead>
              <tr>
                {columns.map((name, index) => (
                  <th key={name} scope="col" className={name === "동작" || (pinLast && index === columns.length - 1) ? "act" : undefined}>
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>{list.items.map(renderRow)}</tbody>
          </table>
        </div>
      ) : null}
      {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={onMore} /> : null}
      {list.nextCursor && !list.moreError ? (
        <Button variant="secondary" size="medium" className="cn-act-gray" onClick={onMore} disabled={list.loadingMore}>
          {list.loadingMore ? "불러오는 중" : "더 보기"}
        </Button>
      ) : null}
    </div>
  );
}
