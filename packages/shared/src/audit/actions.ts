// 감사 로그 동작 코드와 대상 종류 (명세 02 F-OPS-05 표).
// 명세가 코드 이름을 정한 것은 `DEVICE_EVENT_TOO_OLD`·`DEVICE_EVENT_MISMATCH` 둘뿐입니다(부록 B 241번).
// 나머지 이름은 표의 동작을 옮긴 `[제안]`이라 팀 확인 전입니다. 이름을 바꿀 때는 이 표만 고칩니다.
// 동작마다 대상 종류가 하나로 정해져 있어 호출하는 쪽은 대상 ID만 넘깁니다.

export const AUDIT_TARGET_TYPES = ["USER", "RECIPIENT", "DEVICE", "INCIDENT", "REPORT", "SETTINGS"] as const;
export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

interface ActionSpec {
  /** 명세 표의 분류 */
  group: "계정" | "대상자" | "기기" | "사건" | "보고서" | "관리자";
  targetType: AuditTargetType;
  /** 사건 대응 화면(`ST-020`)과 자동 신고의 비상 기록 대상. 관리자 화면 동작은 절대 넣지 않습니다. */
  emergencyFallback?: true;
}

const SPECS = {
  // 계정
  ACCOUNT_APPROVED: { group: "계정", targetType: "USER" },
  ACCOUNT_REJECTED: { group: "계정", targetType: "USER" },
  LOGIN_LOCKED: { group: "계정", targetType: "USER" },
  PASSWORD_RESET: { group: "계정", targetType: "USER" },
  // 계정 정지·해제(F-AUTH-09, 이슈 #163). 명세 표에 이름이 없는 `[제안]`입니다.
  ACCOUNT_SUSPENDED: { group: "계정", targetType: "USER" },
  ACCOUNT_RESUMED: { group: "계정", targetType: "USER" },
  BACKUP_CODE_ISSUED: { group: "계정", targetType: "USER" },
  BACKUP_CODE_USED: { group: "계정", targetType: "USER" },
  ABSENCE_SET: { group: "계정", targetType: "USER" },
  ABSENCE_CLEARED: { group: "계정", targetType: "USER" },
  // 대상자
  RECIPIENT_CREATED: { group: "대상자", targetType: "RECIPIENT" },
  RECIPIENT_UPDATED: { group: "대상자", targetType: "RECIPIENT" },
  ASSIGNMENT_CHANGED: { group: "대상자", targetType: "RECIPIENT" },
  GUARDIAN_LINKED: { group: "대상자", targetType: "RECIPIENT" },
  GUARDIAN_UNLINKED: { group: "대상자", targetType: "RECIPIENT" },
  RECIPIENT_ADDRESS_VIEWED: { group: "대상자", targetType: "RECIPIENT" },
  RECIPIENT_PHONE_REGISTERED: { group: "대상자", targetType: "RECIPIENT" },
  RECIPIENT_PHONE_DISCONNECTED: { group: "대상자", targetType: "RECIPIENT" },
  // 안부확인 기록 수정·취소(F-VLOG-02 6·7번, F-VLOG-04·05. "고친 내용은 감사 로그에 남깁니다"는 6번에만 있음). 명세에는 부록 B 279번([제안])으로 올라 있습니다(이슈 #114).
  // 대상 종류에 안부확인이 없어 대상은 대상자이고, 기록 ID와 바꾼 칸 이름은 `detail`에 넣습니다(값은 넣지 않음).
  VISIT_LOG_EDITED: { group: "대상자", targetType: "RECIPIENT" },
  VISIT_LOG_CANCELLED: { group: "대상자", targetType: "RECIPIENT" },
  // 도움 요청 1시간 상한 초과(F-DET-05, 보안 SR-35, 보안 이벤트 `detail.securityEvent`, #170). 이름은 [제안]입니다.
  // 주체는 대상자 폰(`DEVICE`, 대상자 폰 ID)이고, `detail`에는 상한·센 건수만 넣습니다.
  HELP_REQUEST_LIMITED: { group: "대상자", targetType: "RECIPIENT" },
  // 기기
  // 등록 코드(QR) 발급(F-DEV-01, 이슈 #94). 명세 F-OPS-05 표에 이름이 없는 `[제안]`입니다. 아직 기기가 없으므로 대상은 대상자이고,
  // 코드 ID와 위치 라벨만 `detail`에 넣습니다(코드·해시·표시 이름은 넣지 않음).
  DEVICE_REGISTRATION_CODE_ISSUED: { group: "기기", targetType: "RECIPIENT" },
  DEVICE_REGISTERED: { group: "기기", targetType: "DEVICE" },
  DEVICE_TOKEN_REVOKED: { group: "기기", targetType: "DEVICE" },
  DEVICE_EVENT_TOO_OLD: { group: "기기", targetType: "DEVICE" },
  DEVICE_EVENT_MISMATCH: { group: "기기", targetType: "DEVICE" },
  // 재확인 좌표의 반복 거부(F-DET-07, 보안 이벤트). 이름은 [제안]이라 팀 확인 전입니다 (#101).
  DEVICE_RECHECK_REJECTED: { group: "기기", targetType: "DEVICE" },
  // 사건
  // 조치 저장은 감사 로그 저장이 실패해도 막지 않고 비상 기록을 남깁니다(이슈 #108 할 일 8). 명세 02 F-OPS-05와 부록 B 261번도 12/10에 이 다섯으로 맞췄습니다(이슈 #445).
  INCIDENT_ACTION_RECORDED: { group: "사건", targetType: "INCIDENT", emergencyFallback: true },
  INCIDENT_RESULT_CLASSIFIED: { group: "사건", targetType: "INCIDENT" },
  EMERGENCY_CALL_REPORTED: { group: "사건", targetType: "INCIDENT" },
  EMERGENCY_CALL_ADDRESS_DECRYPTED: { group: "사건", targetType: "INCIDENT", emergencyFallback: true },
  INCIDENT_ADDRESS_VIEWED: { group: "사건", targetType: "INCIDENT", emergencyFallback: true },
  INCIDENT_PHONE_VIEWED: { group: "사건", targetType: "INCIDENT", emergencyFallback: true },
  INCIDENT_LIVE_VIEWED: { group: "사건", targetType: "INCIDENT", emergencyFallback: true },
  INCIDENT_LIVE_EXTENDED: { group: "사건", targetType: "INCIDENT" },
  CONTACT_VIEW_EXTENDED: { group: "사건", targetType: "INCIDENT" },
  // "상태 확인됨"(F-ESC-10 4번, #129). 상태 변경과 같은 트랜잭션에 남깁니다(비상 기록 대상 아님). `[제안]` (12/11 팀 확인)
  INCIDENT_STATE_CONFIRMED: { group: "사건", targetType: "INCIDENT" },
  // 보고서
  REPORT_VIEWED: { group: "보고서", targetType: "REPORT" },
  REPORT_EDITED: { group: "보고서", targetType: "REPORT" },
  REPORT_APPROVED: { group: "보고서", targetType: "REPORT" },
  REPORT_REJECTED: { group: "보고서", targetType: "REPORT" },
  REPORT_DELIVERED: { group: "보고서", targetType: "REPORT" },
  REPORT_RESENT: { group: "보고서", targetType: "REPORT" },
  REPORT_QUESTION_ASKED: { group: "보고서", targetType: "REPORT" },
  // 관리자
  ADMIN_REPORT_VIEWED: { group: "관리자", targetType: "REPORT" },
  ADMIN_VISIT_LOG_VIEWED: { group: "관리자", targetType: "RECIPIENT" },
  ADMIN_SETTINGS_VIEWED: { group: "관리자", targetType: "SETTINGS" },
  // 관리자 모의 낙상(F-ADM-05, 부록 B 298번, #415). 대상은 고른 기기이고 `detail`은 `scenario`, `incidentId`(만들었을 때만), `traceId`, `reason`(거부 때 오류 코드)만.
  ADMIN_MOCK_FALL_TRIGGERED: { group: "관리자", targetType: "DEVICE" },
  // LLM 모델 별칭 변경(F-ADM-04, 부록 B 288·317번, #417). 대상 ID는 null이고 작업은 `detail.task`에만. `detail`은 `task`, `previousModel`, `newModel`만(contracts `AdminLlmModelChangedDetail`).
  // 별칭 저장과 같은 트랜잭션에 남깁니다(비상 기록 대상 아님). `[제안]`
  ADMIN_LLM_MODEL_CHANGED: { group: "관리자", targetType: "SETTINGS" },
  // 낙상 감지 민감도 묶음 저장(F-ADM-04, 06장 3-12, 부록 B 327번, #673). 대상 ID는 null이고 `detail`은 `previousPreset`, `newPreset`만(contracts `AdminFallSensitivityChangedDetail`).
  // 묶음 저장과 같은 트랜잭션에 남깁니다(비상 기록 대상 아님). `[제안]`, 보안 확인 전
  ADMIN_FALL_SENSITIVITY_CHANGED: { group: "관리자", targetType: "SETTINGS" },
  // 기관 정보 수정(F-RCP-01, 부록 B 353번, #896). 대상 ID는 null이고 `detail`은 `agencyId`, `changedFields`(바뀐 항목 이름)만(contracts `AdminAgencyUpdatedDetail`). 값은 넣지 않습니다.
  // 수정과 같은 트랜잭션에 남깁니다(비상 기록 대상 아님). `[제안]`, 보안 확인 전
  ADMIN_AGENCY_UPDATED: { group: "관리자", targetType: "SETTINGS" },
} as const satisfies Record<string, ActionSpec>;

export const AUDIT_ACTIONS = Object.keys(SPECS) as AuditAction[];
export type AuditAction = keyof typeof SPECS;

/** 비상 기록을 쓸 수 있는 동작(사건 대응 화면의 주소·전화번호·실시간 열람, 자동 신고의 주소 복호화, 조치 저장). */
export type EmergencyAuditAction = {
  [A in AuditAction]: (typeof SPECS)[A] extends { emergencyFallback: true } ? A : never;
}[AuditAction];

export const EMERGENCY_AUDIT_ACTIONS = AUDIT_ACTIONS.filter(
  (a): a is EmergencyAuditAction => "emergencyFallback" in SPECS[a],
);

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === "string" && Object.hasOwn(SPECS, value);
}

export function isEmergencyAuditAction(value: unknown): value is EmergencyAuditAction {
  return isAuditAction(value) && "emergencyFallback" in SPECS[value];
}

export function targetTypeOf(action: AuditAction): AuditTargetType {
  return SPECS[action].targetType;
}

export function groupOf(action: AuditAction): ActionSpec["group"] {
  return SPECS[action].group;
}
