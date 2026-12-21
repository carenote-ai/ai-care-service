// 대상자 폰의 도움 요청·취소·본인 확인 답 API (명세 03 F-DET-05·F-INC-12, 06장 3-2, 이슈 #171). 서버는 #170입니다.
// 모두 대상자 폰 토큰(`RecipientPhoneSession.http`)으로 부릅니다. 응답 형식이 맞지 않으면 `NetworkError`입니다.
import {
  HelpRequestCancellationResponse,
  HelpRequestResponse,
  SelfCheckResponse,
  type SelfCheckReply,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "../../api/client.js";

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** `POST /help-requests`. 같은 `clientRequestId`로 다시 보내면 서버가 처음 결과를 돌려줍니다(다시 시도해도 사건이 둘이 되지 않음). */
export async function requestHelp(http: Http, clientRequestId: string): Promise<HelpRequestResponse> {
  return parse(HelpRequestResponse, await http.request<unknown>("POST", "/help-requests", { body: { clientRequestId } }));
}

/** `POST /help-requests/{incidentId}/cancellation` */
export async function cancelHelp(http: Http, incidentId: string): Promise<HelpRequestCancellationResponse> {
  return parse(HelpRequestCancellationResponse, await http.request<unknown>("POST", `/help-requests/${encodeURIComponent(incidentId)}/cancellation`));
}

/** `POST /incidents/{incidentId}/self-check` */
export async function replySelfCheck(http: Http, incidentId: string, reply: SelfCheckReply): Promise<SelfCheckResponse> {
  return parse(SelfCheckResponse, await http.request<unknown>("POST", `/incidents/${encodeURIComponent(incidentId)}/self-check`, { body: { reply } }));
}
