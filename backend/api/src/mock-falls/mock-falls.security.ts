import type { MockFallScenario, Role } from "@ai-care/contracts";
import type { Logger } from "@ai-care/shared";

// 관리자 모의 낙상(F-ADM-05)에서 보안 확인 전인 것을 한 곳에 모읍니다(명세 부록 B 299번, 보안 인수인계 #24 12/10 댓글의 5가지).
// 답이 오면 서버는 이 파일을, 화면은 `apps/admin-web/src/pages/AD-060_IncidentMonitor/mockFallSecurity.ts`를 고칩니다.
// 확인 전에는 명세가 정한 대로만 두고 스위치는 기본 꺼짐입니다.
//
// 1. 관리자 계정 하나로 실제 알림(FCM 긴급 푸시, Discord 모의 119)을 일으키는 권한 → `MOCK_FALL_ROLES`(지금 관리자 역할만, 다른 관리자의 승인 없음)
// 2. 2단계 확인이나 다른 관리자의 승인 → 화면의 확인 창 하나(admin-web `mockFallSecurity.ts`). 서버는 따로 확인하지 않습니다.
// 3. 운영에서 스위치를 켜는 절차(누가, 언제부터 언제까지) → `isMockFallEnabled`(환경변수 `MOCK_FALL_ENABLED`가 정확히 `true`일 때만). 켜는 시간 제한은 두지 않았습니다.
// 4. 감사 로그 밖의 운영 채널(Discord) 알림 → `notifyOutsideAudit`(지금은 보내지 않음, 로그 한 줄만)
// 5. 모의 사건이 119 상한(대상자 하루, 시스템 전체)을 실제 사건과 같이 쓰는 것 → 바꾸지 않음. 119 접수 공통 함수의 상한(`call-gate.ts`)이 실제 사건과 똑같이 셉니다.

/** 1번: 모의 낙상 API를 부를 수 있는 역할. */
export const MOCK_FALL_ROLES = ["ADMIN"] as const satisfies readonly Role[];

/** 3번: 스위치. 값이 정확히 `true`일 때만 켭니다. 비어 있거나 다른 값(`TRUE`, `1` 포함)이면 꺼짐입니다(명세 F-OPS-01). */
export function isMockFallEnabled(value: string | undefined): boolean {
  return value === "true";
}

export interface MockFallTriggered {
  adminUserId: string;
  deviceId: string;
  scenario: MockFallScenario;
  incidentId: string;
  traceId: string;
}

/**
 * 4번: 감사 로그 밖의 알림. 보안 확인 전이라 운영 채널로 보내지 않고 정보 로그 한 줄만 남깁니다(ID와 각본만).
 * 보내기로 정하면 여기서 운영 알림(`sendOpsAlert`)을 부릅니다. 던지지 않습니다.
 */
export async function notifyOutsideAudit(input: MockFallTriggered, logger: Logger): Promise<void> {
  logger.info("관리자 모의 낙상을 보냄", {
    traceId: input.traceId,
    incidentId: input.incidentId,
    userId: input.adminUserId,
    deviceId: input.deviceId,
    scenario: input.scenario,
  });
}
