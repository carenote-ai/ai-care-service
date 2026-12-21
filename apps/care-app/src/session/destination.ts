// 로그인 뒤 갈 곳을 정하는 한 함수 (이슈 #83 할 일 2, 명세 F-AUTH-04·05).
// 순서: 승인 대기·반려 `CM-030` → 새 비밀번호 `CM-011` → 권한 설정 `CM-040` → 역할별 홈.
import type { Role, UserStatus } from "@ai-care/contracts";
import { ROUTES } from "../routes.js";

/** care-app에서 들어갈 수 없는 이유 */
export type BlockReason = "ADMIN" | "SUSPENDED" | "RECIPIENT";

export type Destination = { kind: "route"; to: string } | { kind: "blocked"; reason: BlockReason };

export interface DestinationInput {
  role: Role;
  status: UserStatus;
  mustChangePassword: boolean;
  needsPermissionSetup: boolean;
}

/** 역할별 홈. 홈이 없는 역할(관리자, 대상자)은 `null` */
export function homeFor(role: Role): string | null {
  switch (role) {
    case "CARE_WORKER":
      return ROUTES.careWorkerHome;
    case "SOCIAL_WORKER":
      return ROUTES.socialWorkerHome;
    case "GUARDIAN":
      return ROUTES.guardianHome;
    default:
      return null;
  }
}

export function decideDestination({ role, status, mustChangePassword, needsPermissionSetup }: DestinationInput): Destination {
  if (role === "ADMIN") return { kind: "blocked", reason: "ADMIN" };
  if (role === "RECIPIENT") return { kind: "blocked", reason: "RECIPIENT" }; // 대상자 폰은 로그인 없이 RC-010을 엽니다(F-AUTH-11).
  if (status === "SUSPENDED") return { kind: "blocked", reason: "SUSPENDED" };
  if (status === "PENDING" || status === "REJECTED") return { kind: "route", to: ROUTES.pendingApproval };
  if (mustChangePassword) return { kind: "route", to: ROUTES.newPassword };
  if (needsPermissionSetup) return { kind: "route", to: ROUTES.permissions };
  return { kind: "route", to: homeFor(role)! };
}

/** "홈으로"가 갈 곳. 역할을 모르거나 앱에 홈이 없는 역할이면 시작 화면(세션을 보고 다시 보냄)입니다(#1052). */
export function roleHome(role: Role | undefined): string {
  return (role && homeFor(role)) ?? ROUTES.start;
}

/** 들어갈 수 없을 때 로그인 화면에 보이는 안내 */
export const BLOCK_MESSAGES: Record<BlockReason, string> = {
  ADMIN: "관리자는 관리자 웹을 사용합니다.",
  SUSPENDED: "정지된 계정입니다. 기관 관리자에게 문의하세요.",
  RECIPIENT: "이 계정은 담당자 앱에서 사용할 수 없습니다.",
};
