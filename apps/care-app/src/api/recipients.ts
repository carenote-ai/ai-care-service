import { DashboardItem, GuardianRecipientListItem, RecipientAssignment } from "@ai-care/contracts";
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

/**
 * 보호자에게 연결된 어르신 목록(보호자 홈 `GD-010`, 보호자 범위 `GET /recipients`).
 * 허용 목록 형식(`GuardianRecipientListItem`)이 아닌 응답은 오류 상태로 던져, 점수·주소 같은 값이 화면 근처에 오지 않게 합니다.
 */
export async function listGuardianRecipients(http: Http): Promise<GuardianRecipientListItem[]> {
  const data = await http.request<unknown>("GET", "/recipients");
  const parsed = GuardianRecipientListItem.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/**
 * 대상자의 배정 목록 `GET /recipients/{recipientId}/assignments` (그 대상자에 배정된 담당자와 관리자). 결과 분류 칩을 누를 수 있는지
 * (1·2차 배정자인지) 화면이 보는 데 씁니다. 권한은 서버가 다시 확인합니다.
 */
export async function listRecipientAssignments(http: Http, recipientId: string): Promise<RecipientAssignment[]> {
  const data = await http.request<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/assignments`);
  const parsed = RecipientAssignment.array().safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
