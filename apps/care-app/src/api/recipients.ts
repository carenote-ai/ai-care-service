import { DashboardItem } from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

/**
 * 담당 대상자 목록(대시보드 모양, 명세 6장 8-4). 생활지원사 홈의 "오늘 대상자 목록"에 씁니다.
 * 서버가 아직 `view=dashboard`를 모르고 기본 목록(`RecipientListItem`)을 주면 `level`·`activeIncident` 같은 필드가 없어 화면이 깨지므로,
 * contracts의 `DashboardItem`으로 확인하고 맞지 않으면 화면이 오류 상태(다시 시도)를 보이게 던집니다.
 */
export async function listDashboardRecipients(http: Http): Promise<DashboardItem[]> {
  const data = await http.request<unknown>("GET", "/recipients?view=dashboard");
  const parsed = DashboardItem.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
