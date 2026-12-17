import { Alert, Button, Card } from "@ai-care/ui";
import type { ReactNode } from "react";
import { LIVE_CLOSED_TEXT, formatLiveRemaining, type LiveTimeState } from "./view.js";

export interface LiveTimePanelProps {
  /** 카드 제목. 담당자 `ST-020`은 "실시간", 보호자 `GD-020`은 "실시간 보기"(명세 05장) */
  title: string;
  /** 열람 상태. `null`이면 아직 열람을 시작하지 않았습니다(보호자가 "실시간 보기"를 누르기 전). */
  state: LiveTimeState | null;
  /** 연장 버튼. 1·2차 담당자 화면에만 넘깁니다(보호자 화면에는 연장 버튼이 없음, 05장 `GD-020` 요소 4). */
  extend?: { canExtend: boolean; isPending: boolean; onExtend: () => void };
  /** 연장·열람 요청이 실패했을 때의 안내 */
  notice?: string | null;
  /** 열람 시작 버튼, 실시간 스켈레톤·영상 자리(#184·#185) */
  children?: ReactNode;
}

/**
 * 실시간 열람 영역의 남은 열람 시간과 연장 버튼, 닫힌 이유(명세 03 F-LIVE-01, 05장 `ST-020` 요소 6·`GD-020` 요소 4, 이슈 #183).
 * 버튼을 막을지는 서버가 준 `canExtendLive`가 정합니다(06장 3-4). 화면은 연장 횟수를 세지 않습니다.
 */
export function LiveTimePanel({ title, state, extend, notice, children }: LiveTimePanelProps) {
  return (
    <Card title={title} titleAs="h2">
      {state?.kind === "OPEN" ? (
        <p>
          남은 열람 시간 <strong className="font-bold text-fg-strong">{formatLiveRemaining(state.remainingSec)}</strong>
        </p>
      ) : null}
      {state?.kind === "CLOSED" ? <Alert tone="info">{LIVE_CLOSED_TEXT[state.reason]}</Alert> : null}
      {state?.kind === "OPEN" && extend ? (
        <Button variant="secondary" size="medium" onClick={extend.onExtend} disabled={!extend.canExtend || extend.isPending}>
          10분 연장
        </Button>
      ) : null}
      {notice ? <p role="alert">{notice}</p> : null}
      {children}
    </Card>
  );
}
