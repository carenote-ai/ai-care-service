import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ERRORS } from "../errors/index.js";
import { without } from "../test-helpers.js";
import { UserListItem, UserListQuery } from "../users/index.js";
import {
  AssignableStaffItem,
  AssignmentSelfRequiredDetails,
  GuardianRecipientListItem,
  RecipientActivationNotReadyDetails,
  RecipientActivity,
  RecipientActivityQuery,
  RecipientAdminDetail,
  RecipientAssignment,
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  RecipientDetail,
  RecipientDetailQuery,
  RecipientHasActiveIncidentDetails,
  RecipientListItem,
  RecipientListQuery,
  RecipientStaffDetail,
  RecipientUpdateRequest,
} from "./index.js";
import { ActivationMissing, CareGroup } from "../enums/index.js";

const at = "2026-12-08T14:32:41+09:00";
// 시험용 가짜 값. 실제 사람·주소·전화번호가 아닙니다.
const create = {
  name: "가상대상자01",
  birthDate: "1945-03-02",
  gender: "여",
  addressRegion: "가상시 가상구 가상동",
  addressDetail: "가상아파트 101동 101호",
  phone: "010-0000-0001",
  agencyId: randomUUID(),
  careGroup: "INTENSIVE",
  benefitType: "BASIC",
  serviceStartDate: "2026-12-01",
  sleepStart: "22:00",
  sleepEnd: "06:00",
} as const;
const listItem = {
  id: randomUUID(),
  recipientCode: "TEST-S01",
  name: "가상대상자01",
  status: "ACTIVE",
  addressRegion: "가상시 가상구 가상동",
  careGroup: "INTENSIVE",
  agencyId: randomUUID(),
  serviceStartDate: "2026-12-01",
  addressCheckRequiredAt: null,
};
const detail = {
  ...listItem,
  birthDate: "1945-03-02",
  gender: "여",
  benefitType: "BASIC",
  isSpecializedSupport: false,
  phone: "010-0000-0001",
  sleepStart: "22:00",
  sleepEnd: "06:00",
  collectionConsentedAt: at,
  healthConsentedAt: at,
  liveVideoConsentedAt: null,
  isGuardianAlertEnabled: true,
  onlineDeviceCount: 1,
};
const FORBIDDEN_IN_LIST = ["addressDetail", "phone", "emergencyContacts", "healthNotes", "livingNotes"];

describe("대상자 등록 요청 POST /recipients (F-RCP-02)", () => {
  it("필수 항목만 보내면 기본값이 채워진다", () => {
    const parsed = RecipientCreateRequest.parse(create);
    expect(parsed.isSpecializedSupport).toBe(false);
    expect(parsed.emergencyContacts).toEqual([]);
    expect(parsed.isGuardianAlertEnabled).toBe(false);
  });

  it.each(["name", "birthDate", "gender", "addressRegion", "addressDetail", "careGroup", "benefitType", "serviceStartDate", "sleepStart", "sleepEnd"] as const)(
    "필수 항목 %s이(가) 빠지면 거부한다",
    (key) => {
      const result = RecipientCreateRequest.safeParse(without(create, key));
      expect(result.success).toBe(false);
      expect(result.error?.issues.some((issue) => issue.path[0] === key)).toBe(true);
    },
  );

  it("agencyId는 없어도 되고, 있으면 UUID여야 한다(관리자 필수 검사는 서버, 부록 B 352번)", () => {
    expect(RecipientCreateRequest.safeParse(without(create, "agencyId")).success).toBe(true);
    expect(RecipientCreateRequest.safeParse({ ...create, agencyId: "not-uuid" }).success).toBe(false);
  });

  it("전화번호·동의일은 없어도 된다(동의가 없으면 ACTIVE로 못 바꿀 뿐)", () => {
    const parsed = RecipientCreateRequest.parse(without(create, "phone"));
    expect(parsed.phone).toBeUndefined();
    expect(RecipientCreateRequest.safeParse({ ...create, collectionConsentedAt: null, healthConsentedAt: null, liveVideoConsentedAt: null }).success).toBe(true);
  });

  it("구역(ROI)·주민등록번호는 받지 않는다(모르는 키는 버린다)", () => {
    const parsed = RecipientCreateRequest.parse({ ...create, roi: [[0, 0]], residentRegistrationNumber: "000000-0000000" });
    expect(parsed).not.toHaveProperty("roi");
    expect(parsed).not.toHaveProperty("residentRegistrationNumber");
  });

  it("생활환경은 500자, 기저질환은 300자까지다", () => {
    expect(RecipientCreateRequest.safeParse({ ...create, livingNotes: "가".repeat(500), healthNotes: "가".repeat(300) }).success).toBe(true);
    expect(RecipientCreateRequest.safeParse({ ...create, livingNotes: "가".repeat(501) }).success).toBe(false);
    expect(RecipientCreateRequest.safeParse({ ...create, healthNotes: "가".repeat(301) }).success).toBe(false);
  });

  it("취침 시간대·날짜 형식을 지킨다", () => {
    expect(RecipientCreateRequest.safeParse({ ...create, sleepStart: "25:00" }).success).toBe(false);
    expect(RecipientCreateRequest.safeParse({ ...create, serviceStartDate: "2026/12/01" }).success).toBe(false);
    expect(RecipientCreateRequest.safeParse({ ...create, collectionConsentedAt: "2026-12-08" }).success).toBe(false);
  });

  it("대상구분·수급여부는 enum 값만 받는다", () => {
    expect(RecipientCreateRequest.safeParse({ ...create, careGroup: "VIP" }).success).toBe(false);
    expect(RecipientCreateRequest.safeParse({ ...create, benefitType: "ALL" }).success).toBe(false);
  });

  it("비상연락망은 이름·관계·전화번호를 모두 담는다", () => {
    const contact = { name: "가상보호자", relationship: "자녀", phone: "010-0000-0002" };
    expect(RecipientCreateRequest.safeParse({ ...create, emergencyContacts: [contact] }).success).toBe(true);
    expect(RecipientCreateRequest.safeParse({ ...create, emergencyContacts: [without(contact, "phone")] }).success).toBe(false);
  });
});

describe("대상자 수정 요청 PATCH /recipients/{recipientId} (F-RCP-02, 부록 B 135번)", () => {
  it("보낸 필드만 받고, 빈 본문은 거부한다", () => {
    expect(RecipientUpdateRequest.parse({ name: "가상대상자02" })).toEqual({ name: "가상대상자02" });
    expect(RecipientUpdateRequest.safeParse({}).success).toBe(false);
  });

  it("기본값을 채우지 않는다(안 보낸 필드를 덮어쓰지 않음)", () => {
    const parsed = RecipientUpdateRequest.parse({ name: "가상대상자02" });
    expect(parsed).not.toHaveProperty("isSpecializedSupport");
    expect(parsed).not.toHaveProperty("emergencyContacts");
    expect(parsed).not.toHaveProperty("isGuardianAlertEnabled");
  });

  it("status는 ACTIVE·INACTIVE만 보낼 수 있다(PREPARING으로 돌아가지 않음)", () => {
    expect(RecipientUpdateRequest.safeParse({ status: "ACTIVE" }).success).toBe(true);
    expect(RecipientUpdateRequest.safeParse({ status: "INACTIVE" }).success).toBe(true);
    expect(RecipientUpdateRequest.safeParse({ status: "PREPARING" }).success).toBe(false);
  });

  it("isAddressCheckResolved는 true만 받는다", () => {
    expect(RecipientUpdateRequest.safeParse({ isAddressCheckResolved: true }).success).toBe(true);
    expect(RecipientUpdateRequest.safeParse({ isAddressCheckResolved: false }).success).toBe(false);
  });

  it("동의 철회는 동의일 null로 보낸다", () => {
    expect(RecipientUpdateRequest.parse({ liveVideoConsentedAt: null })).toEqual({ liveVideoConsentedAt: null });
    expect(RecipientUpdateRequest.parse({ collectionConsentedAt: null })).toEqual({ collectionConsentedAt: null });
  });

  it("전화번호·기저질환을 null로 지울 수 있다", () => {
    expect(RecipientUpdateRequest.safeParse({ phone: null, healthNotes: null, livingNotes: null }).success).toBe(true);
  });
});

describe("대상자 응답 (허용 목록)", () => {
  it("목록 항목에는 상세 주소·전화번호·비상연락망·건강정보가 없다", () => {
    expect(RecipientListItem.safeParse(listItem).success).toBe(true);
    const keys = Object.keys(RecipientListItem.shape);
    for (const forbidden of FORBIDDEN_IN_LIST) expect(keys, forbidden).not.toContain(forbidden);
  });

  it("준비 중 대상자에만 못 채운 조건 activationMissing이 있고, 칸이 없으면 운영 중이다 (부록 B 356번, #953)", () => {
    const missing = ["ASSIGNMENT", "ONLINE_DEVICE"];
    expect(RecipientListItem.parse({ ...listItem, status: "PREPARING", activationMissing: missing }).activationMissing).toEqual(missing);
    expect(RecipientListItem.parse(listItem).activationMissing).toBeUndefined();
    expect(RecipientListItem.safeParse({ ...listItem, activationMissing: ["UNKNOWN"] }).success).toBe(false);
    for (const value of ActivationMissing.options) expect(RecipientListItem.safeParse({ ...listItem, activationMissing: [value] }).success, value).toBe(true);
  });

  it("목록 항목은 필드를 빼지 않고 빈 값은 null이다", () => {
    expect(RecipientListItem.safeParse(without(listItem, "addressCheckRequiredAt")).success).toBe(false);
    expect(RecipientListItem.safeParse({ ...listItem, addressCheckRequiredAt: at }).success).toBe(true);
  });

  it("담당자용 상세에는 상세 주소·비상연락망·생활환경·기저질환이 없다", () => {
    expect(RecipientDetail.safeParse(detail).success).toBe(true);
    const keys = Object.keys(RecipientDetail.shape);
    for (const forbidden of ["addressDetail", "emergencyContacts", "healthNotes", "livingNotes"]) expect(keys, forbidden).not.toContain(forbidden);
  });

  it("상세에는 켜져 있는 감지 폰 수가 있다", () => {
    expect(RecipientDetail.safeParse(without(detail, "onlineDeviceCount")).success).toBe(false);
    expect(RecipientDetail.safeParse({ ...detail, onlineDeviceCount: -1 }).success).toBe(false);
  });

  it("관리자용 상세는 상세 주소·비상연락망·생활환경·기저질환을 더한다", () => {
    const admin = {
      ...detail,
      addressDetail: "가상아파트 101동 101호",
      emergencyContacts: [],
      livingNotes: null,
      healthNotes: null,
      falseAutoCallCount: 0,
      isFalseAutoCallWarning: false,
    };
    expect(RecipientAdminDetail.safeParse(admin).success).toBe(true);
    expect(RecipientAdminDetail.safeParse(detail).success).toBe(false);
  });

  it("관리자용 상세에는 잘못된 자동 신고 수와 경고 여부가 빠지지 않는다 (F-INC-04 6번, 부록 B 354번)", () => {
    const admin = {
      ...detail,
      addressDetail: "가상아파트 101동 101호",
      emergencyContacts: [],
      livingNotes: null,
      healthNotes: null,
      falseAutoCallCount: 2,
      isFalseAutoCallWarning: true,
    };
    expect(RecipientAdminDetail.safeParse(admin).success).toBe(true);
    expect(RecipientAdminDetail.safeParse(without(admin, "falseAutoCallCount")).success).toBe(false);
    expect(RecipientAdminDetail.safeParse(without(admin, "isFalseAutoCallWarning")).success).toBe(false);
    expect(RecipientAdminDetail.safeParse({ ...admin, falseAutoCallCount: -1 }).success).toBe(false);
    expect(RecipientAdminDetail.safeParse({ ...admin, falseAutoCallCount: 1.5 }).success).toBe(false);
    // 담당자·사회복지사 응답에는 없습니다(관리자만, F-RCP-02 5번).
    expect(Object.keys(RecipientDetail.shape)).not.toContain("falseAutoCallCount");
  });
});

describe("상세 쿼리 GET /recipients/{recipientId} (#485, 부록 B 352번)", () => {
  it("view는 없어도 되고 edit만 받는다", () => {
    expect(RecipientDetailQuery.parse({})).not.toHaveProperty("view");
    expect(RecipientDetailQuery.parse({ view: "edit" }).view).toBe("edit");
    expect(RecipientDetailQuery.safeParse({ view: "dashboard" }).success).toBe(false);
  });
});

describe("목록 쿼리 (규약 5-3)", () => {
  it("limit 기본 20, 최대 100, 문자열 숫자를 읽는다", () => {
    expect(RecipientListQuery.parse({}).limit).toBe(20);
    expect(RecipientListQuery.parse({ limit: "50" }).limit).toBe(50);
    expect(RecipientListQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(RecipientListQuery.safeParse({ limit: "0" }).success).toBe(false);
  });

  it("오프셋 쿼리는 받지 않는다", () => {
    expect(RecipientListQuery.parse({ offset: "20", page: "2" })).not.toHaveProperty("offset");
  });

  it("status 필터는 RecipientStatus 값만 받는다", () => {
    expect(RecipientListQuery.safeParse({ status: "ACTIVE" }).success).toBe(true);
    expect(RecipientListQuery.safeParse({ status: "DELETED" }).success).toBe(false);
  });

  it("view는 없어도 되고 dashboard·offline-cache만 받는다(명세 06장 8-4, #289, #123)", () => {
    expect(RecipientListQuery.parse({})).not.toHaveProperty("view");
    expect(RecipientListQuery.parse({ view: "dashboard", limit: "10" })).toMatchObject({ view: "dashboard", limit: 10 });
    expect(RecipientListQuery.safeParse({ view: "unknown" }).success).toBe(false);
    expect(RecipientListQuery.parse({ view: "offline-cache" }).view).toBe("offline-cache");
  });
});

describe("담당자 배정 PUT·GET /recipients/{recipientId}/assignments (F-RCP-03)", () => {
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();

  it("1·2차와 순서 없는 배정(null)을 받는다", () => {
    const body = { assignments: [{ userId: a, alertPriority: 1 }, { userId: b, alertPriority: 2 }, { userId: c, alertPriority: null }] };
    expect(RecipientAssignmentsReplaceRequest.safeParse(body).success).toBe(true);
  });

  it("alertPriority는 1·2·null만, 빠지면 거부한다", () => {
    expect(RecipientAssignmentsReplaceRequest.safeParse({ assignments: [{ userId: a, alertPriority: 3 }] }).success).toBe(false);
    expect(RecipientAssignmentsReplaceRequest.safeParse({ assignments: [{ userId: a }] }).success).toBe(false);
  });

  it("배정이 비어 있으면 거부한다(사회복지사 1명 이상)", () => {
    expect(RecipientAssignmentsReplaceRequest.safeParse({ assignments: [] }).success).toBe(false);
  });

  it("응답 항목에 수신 가능 여부가 있고 전화번호는 없다", () => {
    const item = { userId: a, name: "가상지원사01", role: "CARE_WORKER", alertPriority: 1, isAlertReachable: true };
    expect(RecipientAssignment.safeParse(item).success).toBe(true);
    expect(RecipientAssignment.safeParse(without(item, "isAlertReachable")).success).toBe(false);
    expect(Object.keys(RecipientAssignment.shape)).not.toContain("phone");
  });
  it("응답 항목의 부재는 기간과 진행 여부만 싣고, 없거나 옛 서버면 비어도 된다(F-RCP-06)", () => {
    const item = { userId: a, name: "가상지원사01", role: "CARE_WORKER", alertPriority: 1, isAlertReachable: true };
    const absence = { startsAt: "2026-12-20T09:00:00+09:00", endsAt: "2026-12-22T18:00:00+09:00", isActive: true };
    expect(RecipientAssignment.parse({ ...item, absence }).absence).toEqual(absence);
    expect(RecipientAssignment.safeParse({ ...item, absence: null }).success).toBe(true);
    expect(RecipientAssignment.safeParse(item).success).toBe(true);
  });
});

describe("배정 후보와 배정 검증 사유 (F-RCP-03, 부록 B 356번, #953)", () => {
  const candidate = { userId: randomUUID(), name: "가상지원사01", role: "CARE_WORKER", isAlertReachable: false };

  it("배정 후보 항목은 허용 목록뿐이고 전화번호·이메일을 받지 않는다", () => {
    expect(AssignableStaffItem.safeParse(candidate).success).toBe(true);
    expect(AssignableStaffItem.safeParse({ ...candidate, role: "SOCIAL_WORKER" }).success).toBe(true);
    expect(AssignableStaffItem.safeParse(without(candidate, "isAlertReachable")).success).toBe(false);
    for (const key of ["phone", "email", "loginId", "alertPriority"]) {
      expect(AssignableStaffItem.safeParse({ ...candidate, [key]: "x" }).success, key).toBe(false);
    }
  });

  it("배정 후보의 역할은 생활지원사·사회복지사뿐이다", () => {
    for (const role of ["ADMIN", "GUARDIAN", "RECIPIENT"]) expect(AssignableStaffItem.safeParse({ ...candidate, role }).success, role).toBe(false);
  });

  it("사회복지사가 자신을 뺀 저장의 details는 { assignments: \"self_required\" }뿐이다", () => {
    expect(AssignmentSelfRequiredDetails.parse({ assignments: "self_required" })).toEqual({ assignments: "self_required" });
    expect(AssignmentSelfRequiredDetails.safeParse({ assignments: "other" }).success).toBe(false);
    expect(AssignmentSelfRequiredDetails.safeParse({ assignments: "self_required", userId: randomUUID() }).success).toBe(false);
    // 오류 코드와 상태 코드는 기존 `VALIDATION_FAILED` 400 그대로입니다.
    expect(ERRORS.VALIDATION_FAILED.httpStatus).toBe(400);
  });
});

describe("사용자 목록 GET /users?status=ACTIVE (F-RCP-03 1번)", () => {
  it("status·role 필터와 커서를 받는다", () => {
    expect(UserListQuery.parse({ status: "ACTIVE" })).toEqual({ status: "ACTIVE", limit: 20 });
    expect(UserListQuery.safeParse({ status: "ACTIVE", role: "CARE_WORKER", cursor: "abc", limit: "100" }).success).toBe(true);
    expect(UserListQuery.safeParse({ status: "DELETED" }).success).toBe(false);
  });

  it("응답 항목에는 로그인 ID·이메일이 없다(전화번호는 관리자 목록 AD-021에만, #163)", () => {
    const item = { id: randomUUID(), name: "가상지원사01", role: "CARE_WORKER", status: "ACTIVE", agencyId: randomUUID() };
    expect(UserListItem.safeParse(item).success).toBe(true);
    expect(UserListItem.safeParse({ ...item, agencyId: null }).success).toBe(true);
    const keys = Object.keys(UserListItem.shape);
    for (const forbidden of ["loginId", "email", "passwordHash"]) expect(keys, forbidden).not.toContain(forbidden);
  });
});

describe("오류 details (F-RCP-02·03)", () => {
  it("RECIPIENT_HAS_ACTIVE_INCIDENT은 켜져 있는 감지 폰 수를 싣는다", () => {
    expect(ERRORS.RECIPIENT_HAS_ACTIVE_INCIDENT.httpStatus).toBe(409);
    expect(RecipientHasActiveIncidentDetails.safeParse({ onlineDeviceCount: 2 }).success).toBe(true);
    expect(RecipientHasActiveIncidentDetails.safeParse({}).success).toBe(false);
  });

  it("RECIPIENT_ACTIVATION_NOT_READY는 409이고 못 채운 조건을 하나 이상 싣는다", () => {
    expect(ERRORS.RECIPIENT_ACTIVATION_NOT_READY.httpStatus).toBe(409);
    expect(RecipientActivationNotReadyDetails.safeParse({ missing: ["ASSIGNMENT", "ONLINE_DEVICE"] }).success).toBe(true);
    expect(RecipientActivationNotReadyDetails.safeParse({ missing: [] }).success).toBe(false);
    expect(RecipientActivationNotReadyDetails.safeParse({ missing: ["SOMETHING"] }).success).toBe(false);
  });

  it("못 채운 조건은 이슈 #90의 ACTIVE 조건과 같다", () => {
    expect(ActivationMissing.options).toEqual(["ASSIGNMENT", "COLLECTION_CONSENT", "HEALTH_CONSENT", "ONLINE_DEVICE", "ALERT_UNREACHABLE"]);
  });

  it("ASSIGNMENT_CONFLICT·USER_HAS_ALERT_ASSIGNMENT은 409다", () => {
    expect(ERRORS.ASSIGNMENT_CONFLICT.httpStatus).toBe(409);
    expect(ERRORS.USER_HAS_ALERT_ASSIGNMENT.httpStatus).toBe(409);
  });
});

const GUARDIAN_ITEM_ID = "11111111-1111-4111-8111-111111111111";
const guardianBase = {
  id: GUARDIAN_ITEM_ID,
  name: "가상대상자01",
  phone: null,
  condition: "NORMAL",
  activeIncident: null,
  lastReportDeliveredAt: null,
  agency: { name: "테스트 기관", phone: "02-000-0000" },
};

describe("GuardianRecipientListItem (보호자 범위 목록 항목)", () => {
  it("허용 목록 키만 받는다", () => {
    expect(GuardianRecipientListItem.safeParse(guardianBase).success).toBe(true);
    expect(Object.keys(GuardianRecipientListItem.shape).sort()).toEqual(
      ["activeIncident", "agency", "condition", "id", "lastReportDeliveredAt", "name", "phone"],
    );
  });

  it("진행 중 사건은 id·type·detectedAt만 갖는다", () => {
    const withIncident = { ...guardianBase, condition: "CHECK_NEEDED", activeIncident: { id: GUARDIAN_ITEM_ID, type: "FALL", detectedAt: "2026-12-09T10:00:00+09:00" } };
    expect(GuardianRecipientListItem.safeParse(withIncident).success).toBe(true);
    const leaked = { ...withIncident, activeIncident: { ...withIncident.activeIncident, score: 0.9 } };
    expect(GuardianRecipientListItem.safeParse(leaked).success).toBe(false);
  });

  it("점수·기기 상태·주소·담당자 전화번호 같은 키가 끼면 거부한다", () => {
    for (const extra of ["suspicionScore", "devices", "addressRegion", "assigneePhone", "birthDate"]) {
      expect(GuardianRecipientListItem.safeParse({ ...guardianBase, [extra]: 1 }).success, extra).toBe(false);
    }
  });

  it("condition은 NORMAL·CHECK_NEEDED만 받는다", () => {
    expect(GuardianRecipientListItem.safeParse({ ...guardianBase, condition: "ACTIVE" }).success).toBe(false);
  });
});

describe("대상자 담당자 상세·활동 요약 (#120)", () => {
  const staff = {
    id: randomUUID(),
    recipientCode: "RC-000001",
    name: "가상대상자01",
    age: 81,
    gender: "여",
    careGroup: "GENERAL",
    status: "ACTIVE",
    level: "NORMAL",
    phone: null,
    assignees: [{ userId: randomUUID(), name: "가상담당자", role: "CARE_WORKER", alertPriority: 1 }],
  };

  it("담당자 상세는 허용 목록 밖의 필드를 받지 않는다", () => {
    const extra = ["birthDate", "addressDetail", "addressRegion", "benefitType", "healthNotes", "emergencyContacts"];
    expect(RecipientStaffDetail.safeParse({ ...staff, careGroup: CareGroup.options[0] }).success).toBe(true);
    for (const key of extra) {
      expect(RecipientStaffDetail.safeParse({ ...staff, careGroup: CareGroup.options[0], [key]: "x" }).success).toBe(false);
    }
  });

  it("담당자 상세의 activationMissing은 준비 중일 때만 싣고 ActivationMissing 값만 받는다 (부록 B 356번, #953)", () => {
    const base = { ...staff, careGroup: CareGroup.options[0] };
    expect(RecipientStaffDetail.parse({ ...base, status: "PREPARING", activationMissing: ["COLLECTION_CONSENT", "ALERT_UNREACHABLE"] }).activationMissing).toEqual(["COLLECTION_CONSENT", "ALERT_UNREACHABLE"]);
    expect(RecipientStaffDetail.parse(base).activationMissing).toBeUndefined();
    expect(RecipientStaffDetail.safeParse({ ...base, activationMissing: ["ELSE"] }).success).toBe(false);
  });

  it("활동 요약은 24시간 칸이어야 하고 날짜는 없어도 된다", () => {
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, activityIndex: null, isDisconnected: false }));
    const activity = { date: "2026-12-16", postureMinutes: { standing: 0, sitting: 0, lying: 0, absent: 0 }, cameras: [], hourly };
    expect(RecipientActivity.safeParse(activity).success).toBe(true);
    expect(RecipientActivity.safeParse({ ...activity, hourly: hourly.slice(1) }).success).toBe(false);
    expect(RecipientActivityQuery.safeParse({}).success).toBe(true);
    expect(RecipientActivityQuery.safeParse({ date: "2026-13-01" }).success).toBe(false);
  });
});
