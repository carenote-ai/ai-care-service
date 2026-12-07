import type { ReactNode } from "react";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

export type ListStateProps = {
  /** 목록 대신 보일 상태. 항목이 있으면 이 부품을 쓰지 않고 항목을 그립니다. */
  state: "loading" | "empty" | "error";
  /** "항목 없음" 문구. 기본은 "항목이 없습니다" */
  emptyMessage?: ReactNode;
  /** 항목 없음에 함께 두는 "다음에 할 일" 버튼 (명세 5장 11) */
  emptyAction?: ReactNode;
  /** "불러오지 못함" 문구 */
  errorMessage?: ReactNode;
  /** 있으면 "다시 시도" 버튼을 보입니다. */
  onRetry?: () => void;
};

/** 모든 목록 화면의 세 상태: 불러오는 중, 항목 없음, 불러오지 못함(다시 시도) (명세 01장 10). */
export function ListState({
  state,
  emptyMessage = "항목이 없습니다.",
  emptyAction,
  errorMessage = "불러오지 못했습니다.",
  onRetry,
}: ListStateProps) {
  if (state === "loading") {
    return (
      <div className="cn-state" role="status" aria-busy="true">
        <Icon name="refresh" className="cn-spin" />
        <p>불러오는 중입니다.</p>
      </div>
    );
  }
  if (state === "empty") {
    return (
      <div className="cn-state" role="status">
        <p>{emptyMessage}</p>
        {emptyAction}
      </div>
    );
  }
  return (
    <div className="cn-state" role="alert">
      <p>{errorMessage}</p>
      {onRetry ? (
        <Button variant="secondary" size="medium" onClick={onRetry}>
          다시 시도
        </Button>
      ) : null}
    </div>
  );
}
