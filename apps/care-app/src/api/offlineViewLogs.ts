import {
  OfflineViewLogResponse as OfflineViewLogResponseSchema,
  type OfflineViewLogRequest,
  type OfflineViewLogResponse,
} from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

/**
 * `POST /offline-view-logs`: 서버에 닿지 않는 동안 `CM-090`에서 본 기록을 올립니다(명세 02 F-OPS-05·07).
 * `eventId`가 같으면 서버가 한 줄만 남기므로(`isDuplicate`) 응답을 잃고 다시 보내도 됩니다.
 */
export async function recordOfflineViewLog(http: Http, body: OfflineViewLogRequest): Promise<OfflineViewLogResponse> {
  const data = await http.request<unknown>("POST", "/offline-view-logs", { body });
  const parsed = OfflineViewLogResponseSchema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
