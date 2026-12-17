import { AskEntry } from "@ai-care/ui";
import { useReportChat } from "./context.js";

/** 홈의 "보고서에 질문" 입력칸 한 줄(`CW-010`, `GD-010`). 누르면 질문 시트가 지금 화면의 범위로 열립니다. */
export function ReportChatEntry() {
  const chat = useReportChat();
  return <AskEntry label="보고서에 질문" onClick={() => chat?.open()} />;
}
