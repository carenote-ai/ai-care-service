import { Button, ForbiddenNotice, ListState } from "@ai-care/ui";
import type { ReactNode } from "react";
import type { PagedList } from "./usePagedList.js";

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
}

/** 커서 목록 표의 공통 틀: 불러오는 중·못 불러옴·권한 없음·빈 목록·표·더 보기(`AD-060`~`AD-062`). 줄은 화면이 그립니다. */
export function PagedTable<T>({ list, caption, columns, renderRow, emptyMessage, errorMessage, onReload, onMore }: PagedTableProps<T>) {
  if (list.kind === "loading") return <ListState state="loading" />;
  if (list.kind === "error") return <ListState state="error" errorMessage={errorMessage} onRetry={onReload} />;
  if (list.kind === "forbidden") return <ForbiddenNotice onHome={onReload}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice>;
  if (list.items.length === 0 && !list.nextCursor) {
    return (
      <ListState
        state="empty"
        emptyMessage={emptyMessage}
        emptyAction={
          <Button variant="secondary" size="medium" onClick={onReload}>
            새로 고침
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {list.items.length > 0 ? (
        <table className="w-full text-left">
          <caption className="sr-only">{caption}</caption>
          <thead className="border-b border-border text-meta text-fg-subtle">
            <tr>
              {columns.map((name) => (
                <th key={name} scope="col" className="py-2 pr-4">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{list.items.map(renderRow)}</tbody>
        </table>
      ) : null}
      {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={onMore} /> : null}
      {list.nextCursor && !list.moreError ? (
        <Button variant="secondary" size="medium" onClick={onMore} disabled={list.loadingMore}>
          {list.loadingMore ? "불러오는 중" : "더 보기"}
        </Button>
      ) : null}
    </div>
  );
}
