import { ChatAnswer } from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

export type { ChatAnswer };

/** `POST /chat/questions` 요청(명세 06장 2-7). 범위는 `recipientId`와 `reportId` 가운데 많아야 하나입니다. */
export interface ChatQuestionRequest {
  question: string;
  recipientId?: string;
  reportId?: string;
}

export async function askReport(http: Http, body: ChatQuestionRequest): Promise<ChatAnswer> {
  const parsed = ChatAnswer.safeParse(await http.request<unknown>("POST", "/chat/questions", { body }));
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
