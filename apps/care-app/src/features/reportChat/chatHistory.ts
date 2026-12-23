import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatAnswer } from "../../api/index.js";

/** 앱 메모리에 남기는 질문·답의 최대 턴 수(명세 F-CHAT-04 5번, `[제안]`). 넘으면 오래된 것부터 뺍니다. */
export const CHAT_HISTORY_MAX_TURNS = 20;

export interface ChatTurn {
  id: number;
  question: string;
  /** 질문할 때의 범위 이름(예: "보고서 (12월 18일)"). 앞의 질문이 어느 범위였는지 보여 주는 데 씁니다. */
  scopeLabel: string;
  answer?: ChatAnswer;
  error?: string;
}

export interface ChatHistory {
  turns: ChatTurn[];
  /** 답을 기다리는 질문이 있는지 */
  pending: boolean;
  add(question: string, scopeLabel: string): number;
  patch(id: number, value: Pick<ChatTurn, "answer" | "error">): void;
  clear(): void;
}

/**
 * 질문 시트보다 오래 사는 대화 목록. 앱 메모리(React 상태)에만 두고 서버·기기 저장소에는 쓰지 않습니다.
 * `ownerId`(로그인한 사용자)가 바뀌거나 없어지면 비웁니다.
 */
export function useChatHistory(ownerId: string | null): ChatHistory {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const nextId = useRef(0);

  useEffect(() => {
    setTurns([]);
  }, [ownerId]);

  const add = useCallback((question: string, scopeLabel: string) => {
    const id = nextId.current++;
    setTurns((list) => [...list, { id, question, scopeLabel }].slice(-CHAT_HISTORY_MAX_TURNS));
    return id;
  }, []);
  // 비우거나 밀려난 질문의 답이 늦게 와도 목록에는 들어가지 않습니다(id가 없으면 바꿀 것이 없음).
  const patch = useCallback((id: number, value: Pick<ChatTurn, "answer" | "error">) => {
    setTurns((list) => list.map((t) => (t.id === id ? { ...t, ...value } : t)));
  }, []);
  const clear = useCallback(() => setTurns([]), []);

  const pending = turns.some((t) => !t.answer && !t.error);
  return useMemo(() => ({ turns, pending, add, patch, clear }), [turns, pending, add, patch, clear]);
}
