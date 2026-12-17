import type { Role } from "@ai-care/contracts";
import type { PermissionStatus } from "./devicePermissions.js";

export type PermissionStepId = "notifications" | "battery" | "dnd";

/** 알림을 켜야 끝난 것으로 봅니다. 앱 알림과 "긴급" 채널이 둘 다 켜져 있어야 합니다. */
export function notificationsOn(status: PermissionStatus): boolean {
  return status.notifications && status.emergencyChannel;
}

/** 담당자(생활지원사·사회복지사)만 절전 제외와 방해 금지 예외를 요청합니다. 보호자는 알림만 필수입니다(명세 F-AUTH-06). */
export function isStaff(role: Role): boolean {
  return role === "CARE_WORKER" || role === "SOCIAL_WORKER";
}

export function stepsFor(role: Role): PermissionStepId[] {
  return isStaff(role) ? ["notifications", "battery", "dnd"] : ["notifications"];
}

export function isStepDone(step: PermissionStepId, status: PermissionStatus): boolean {
  if (step === "notifications") return notificationsOn(status);
  if (step === "battery") return status.batteryExempt;
  return status.dndAllowed;
}

/** 로그인 뒤 `CM-040`을 거쳐야 하는지. 상태를 모르면(PC 브라우저, 읽기 실패) 거치지 않습니다. */
export function needsPermissionSetup(role: Role, status: PermissionStatus | null): boolean {
  if (status === null || (!isStaff(role) && role !== "GUARDIAN")) return false;
  return stepsFor(role).some((step) => !isStepDone(step, status));
}
