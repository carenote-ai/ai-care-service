import {
  PushTokenRegisterResponse as PushTokenRegisterResponseSchema,
  type PushTokenRegisterRequest,
  type PushTokenRegisterResponse,
  type PushTokenUpdateRequest,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

/**
 * `POST /push-tokens` (명세 02 F-AUTH-06). 같은 토큰을 다시 등록해도 서버가 그 행을 덮어쓰므로 여러 번 불러도 됩니다.
 * 토큰 값은 이 함수 밖으로 내보내지 않고 오류 메시지에도 싣지 않습니다.
 */
export async function registerPushToken(http: Http, body: PushTokenRegisterRequest): Promise<PushTokenRegisterResponse> {
  const data = await http.request<unknown>("POST", "/push-tokens", { body });
  const parsed = PushTokenRegisterResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** `PATCH /push-tokens/{pushTokenId}`: 알림 권한과 "긴급" 채널 상태 보고(F-AUTH-06 5번). */
export async function updatePushToken(http: Http, pushTokenId: string, body: PushTokenUpdateRequest): Promise<void> {
  await http.request<unknown>("PATCH", `/push-tokens/${encodeURIComponent(pushTokenId)}`, { body });
}
