import type { HomeSummary, Role } from "@ai-care/contracts";
import type { DbExecutor } from "@ai-care/shared/queue";
import { isUserAlertReachable } from "@ai-care/shared/recipients";
import * as repo from "./summary.repository.js";

// `GET /users/me/summary` (명세 06장 8-5, F-MON-02·F-NTF-04, 이슈 #289).
// 배정 확인은 이 서비스가 합니다: 담당자의 건수는 `recipient_assignments`로 배정된 대상자만 셉니다. 응답은 건수와 불리언 하나뿐입니다(허용 목록).
//
// 역할마다 의미 있는 건수만 셉니다(나머지는 0):
// - 생활지원사(`CARE_WORKER`): 진행 중 사건, 보완 요청, 추출 확인 대기
// - 사회복지사(`SOCIAL_WORKER`): 진행 중 사건, 검토 대기 보고서
// - 그 밖의 역할(보호자·관리자): 배정으로 정해지는 건수는 0. 읽지 않은 알림과 수신 가능 여부는 모든 역할이 같은 방식으로 봅니다.

export interface SummaryActor {
  userId: string;
  role: Role;
}

export async function getHomeSummary(db: DbExecutor, actor: SummaryActor): Promise<HomeSummary> {
  const { userId, role } = actor;
  const isCareWorker = role === "CARE_WORKER";
  const isSocialWorker = role === "SOCIAL_WORKER";
  const [activeIncidents, supplementRequests, pendingExtractions, pendingReports, unreadNotifications, isPushReachable] = await Promise.all([
    isCareWorker || isSocialWorker ? repo.countActiveIncidents(db, userId) : 0,
    isCareWorker ? repo.countSupplementRequests(db, userId) : 0,
    isCareWorker ? repo.countPendingExtractions(db, userId) : 0,
    isSocialWorker ? repo.countPendingReports(db, userId) : 0,
    repo.countUnreadNotifications(db, { userId, role }),
    isUserAlertReachable(db, userId),
  ]);
  return { activeIncidents, supplementRequests, pendingExtractions, pendingReports, unreadNotifications, isPushReachable };
}
