// "기록 변경" 자리 (이슈 #114 할 일 6, 명세 04 F-VLOG-02 8번).
// 안부확인을 저장·수정·취소·확인 완료한 뒤(트랜잭션이 끝난 뒤) API가 부릅니다. 지금은 아무것도 하지 않습니다.
// 보고서가 만들어진 뒤 기록이 바뀌었을 때의 "입력이 바뀜" 표시와 사회복지사 알림(`VISIT_LOG_CHANGED`)은 #116이 이 자리에 붙입니다.
// 보고서를 자동으로 다시 만들지 않습니다.

export type VisitLogChangeKind = "CREATED" | "UPDATED" | "CANCELLED" | "CONFIRMED" | "SUPERSEDED";

export interface VisitLogChange {
  kind: VisitLogChangeKind;
  visitLogId: string;
  recipientId: string;
  /** 그 기록의 방문일(`YYYY-MM-DD`). 같은 날짜의 일일 리포트를 찾을 때 씁니다. */
  visitDate: string;
  /** 바꾼 사람(작성자) */
  actorUserId: string;
  traceId: string;
}

export type VisitLogChangedHook = (change: VisitLogChange) => Promise<void>;

/** 기본 구현. 아무것도 하지 않습니다. */
export const onVisitLogChanged: VisitLogChangedHook = async () => undefined;
