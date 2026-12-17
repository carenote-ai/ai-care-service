import { createContext, useContext, useLayoutEffect } from "react";

/** 지금 화면이 알리는 챗봇 범위(명세 05장 `CM-070`의 범위 표). 알리지 않은 화면은 "전체"입니다. */
export type ChatScope = {
  recipientId?: string;
  reportId?: string;
  /** 범위를 보고서로 정한 화면이 그 보고서의 날짜를 알립니다(범위 표시에 씀). */
  reportDate?: string;
  /** 떠 있는 "질문" 버튼과 시트를 숨기는 화면(`ST-020`, `ST-021`) */
  hidden?: boolean;
  /** 화면이 질문 버튼을 직접 두어 떠 있는 버튼만 숨깁니다(`GD-031`). 시트는 열 수 있습니다. */
  hideButton?: boolean;
};

export interface ReportChat {
  setScope(scope: ChatScope): void;
  /** 지금 화면 위에 질문 시트를 엽니다(경로는 바뀌지 않음). */
  open(): void;
}

export const ReportChatContext = createContext<ReportChat | null>(null);

export function useReportChat(): ReportChat | null {
  return useContext(ReportChatContext);
}

/** 화면이 자기 범위를 알립니다. 화면을 떠나면 "전체"로 돌아갑니다. */
export function useChatScope({ recipientId, reportId, reportDate, hidden, hideButton }: ChatScope): void {
  const setScope = useContext(ReportChatContext)?.setScope;
  useLayoutEffect(() => {
    if (!setScope) return;
    setScope({ recipientId, reportId, reportDate, hidden, hideButton });
    return () => setScope({});
  }, [setScope, recipientId, reportId, reportDate, hidden, hideButton]);
}
