// 대상자 화면(`AD-040`~`AD-042`, 이슈 #91) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// #90 서버의 규칙 가운데 화면이 기대는 것만 흉내 냅니다(409 `ASSIGNMENT_CONFLICT`·`RECIPIENT_ACTIVATION_NOT_READY`·`RECIPIENT_HAS_ACTIVE_INCIDENT`, 400 `VALIDATION_FAILED`).
import type { ActivationMissing, AgencyListItem, RecipientAdminDetail, RecipientAssignment, UserAbsence, UserListItem } from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";

export const AGENCY_ID = "00000000-0000-4000-8000-0000000000d1";
export const RECIPIENT_ID = "00000000-0000-4000-8000-0000000000c1";

export const AGENCY: AgencyListItem = { id: AGENCY_ID, sido: "서울", sigungu: "가상구", name: "가상복지관", reportEmail: "agency@example.test", phone: "02-0000-0000" };

/** 담당자 후보. `isAlertReachable`은 서버가 배정 응답에 싣는 "수신 가능" 값입니다. */
export interface Staff extends UserListItem {
  isAlertReachable: boolean;
}

export const STAFF: Staff[] = [
  { id: "00000000-0000-4000-8000-0000000000e1", name: "가상지원사1", role: "CARE_WORKER", status: "ACTIVE", agencyId: AGENCY_ID, isAlertReachable: true },
  { id: "00000000-0000-4000-8000-0000000000e2", name: "가상복지사1", role: "SOCIAL_WORKER", status: "ACTIVE", agencyId: AGENCY_ID, isAlertReachable: true },
  { id: "00000000-0000-4000-8000-0000000000e3", name: "가상지원사2", role: "CARE_WORKER", status: "ACTIVE", agencyId: AGENCY_ID, isAlertReachable: false },
  { id: "00000000-0000-4000-8000-0000000000e4", name: "다른기관지원사", role: "CARE_WORKER", status: "ACTIVE", agencyId: "00000000-0000-4000-8000-0000000000d2", isAlertReachable: true },
];

/** 상세 주소·전화번호·비상연락망·기저질환은 화면에 나오면 안 되는 곳을 확인하려고 알아보기 쉬운 가짜 값을 씁니다. */
export function recipientDetail(overrides: Partial<RecipientAdminDetail> = {}): RecipientAdminDetail {
  return {
    id: RECIPIENT_ID,
    recipientCode: "TEST-R01",
    name: "가상대상자01",
    status: "PREPARING",
    addressRegion: "서울 가상구 가상동",
    careGroup: "GENERAL",
    agencyId: AGENCY_ID,
    serviceStartDate: "2026-12-01",
    addressCheckRequiredAt: null,
    birthDate: "1940-03-02",
    gender: "F",
    benefitType: "BASIC",
    isSpecializedSupport: false,
    phone: "010-0000-0001",
    sleepStart: "22:00",
    sleepEnd: "06:00",
    collectionConsentedAt: "2026-12-01T00:00:00+09:00",
    healthConsentedAt: "2026-12-01T00:00:00+09:00",
    liveVideoConsentedAt: null,
    isGuardianAlertEnabled: false,
    onlineDeviceCount: 1,
    addressDetail: "가상아파트 101동 1001호",
    emergencyContacts: [{ name: "가상가족", relationship: "자녀", phone: "010-0000-0002" }],
    livingNotes: "가상 생활환경",
    healthNotes: "가상 기저질환",
    falseAutoCallCount: 0,
    isFalseAutoCallWarning: false,
    ...overrides,
  };
}

export interface RecipientFakeOptions {
  detail?: RecipientAdminDetail;
  /** 처음 배정. `[userId, 순서]` */
  assignments?: [string, 1 | 2 | null][];
  /** `ACTIVE`로 바꿀 때 서버가 거절하며 돌려줄 빠진 조건 */
  activationMissing?: ActivationMissing[];
  /** 진행 중인 사건이 있어 `INACTIVE`를 거절 */
  hasActiveIncident?: boolean;
  /** 담당자 ID → 진행 중이거나 예정인 부재(F-RCP-06, #194). 배정 응답의 `absence`에 실립니다. */
  absences?: Record<string, UserAbsence>;
}

function fail(status: number, code: string, message: string, details: unknown = null) {
  return json(status, { error: { code, message, details, traceId: "00000000-0000-4000-8000-000000000000" } });
}

/** 가짜 경로를 등록하고, 시험이 들여다볼 상태를 돌려줍니다. */
export function installRecipientFakes(server: FakeServer, options: RecipientFakeOptions = {}) {
  const state = {
    detail: options.detail ?? recipientDetail(),
    assignments: (options.assignments ?? []).map(([userId, alertPriority]) => toAssignment(userId, alertPriority)),
    created: null as RecipientAdminDetail | null,
  };

  function toAssignment(userId: string, alertPriority: 1 | 2 | null): RecipientAssignment {
    const user = STAFF.find((s) => s.id === userId)!;
    return { userId, name: user.name, role: user.role, alertPriority, isAlertReachable: user.isAlertReachable, absence: options.absences?.[userId] ?? null };
  }

  function registerDetail(detail: RecipientAdminDetail) {
    const path = `/recipients/${detail.id}`;
    server.on("GET", path, () => json(200, { data: detail.id === state.detail.id ? state.detail : state.created, meta: { traceId: "t" } }));
    server.on("PATCH", path, ({ body }) => {
      const patch = body as Record<string, unknown>;
      if (patch.status === "ACTIVE" && options.activationMissing?.length) {
        return fail(409, "RECIPIENT_ACTIVATION_NOT_READY", "운영 중으로 바꾸기 위한 조건이 아직 갖춰지지 않았습니다.", { missing: options.activationMissing });
      }
      if (patch.status === "INACTIVE" && options.hasActiveIncident) {
        return fail(409, "RECIPIENT_HAS_ACTIVE_INCIDENT", "진행 중인 사건이 있어 운영을 종료할 수 없습니다.", { onlineDeviceCount: state.detail.onlineDeviceCount });
      }
      const { isAddressCheckResolved, ...rest } = patch;
      const cleared = isAddressCheckResolved === true || "addressDetail" in rest || "addressRegion" in rest;
      state.detail = { ...state.detail, ...(rest as Partial<RecipientAdminDetail>), ...(cleared ? { addressCheckRequiredAt: null } : {}) };
      return json(200, { data: state.detail, meta: { traceId: "t" } });
    });
    server.on("GET", `${path}/assignments`, () => json(200, { data: state.assignments, meta: { traceId: "t" } }));
    server.on("PUT", `${path}/assignments`, ({ body }) => {
      const requested = (body as { assignments: { userId: string; alertPriority: 1 | 2 | null }[] }).assignments;
      const ids = requested.map((a) => a.userId);
      if (new Set(ids).size !== ids.length) return fail(409, "ASSIGNMENT_CONFLICT", "1차와 2차 담당자는 서로 다른 사람이어야 합니다.");
      const other = requested.findIndex((a) => STAFF.find((s) => s.id === a.userId)?.agencyId !== AGENCY_ID);
      if (other >= 0) return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.", { fields: [{ field: `assignments[${other}].userId`, reason: "agency_mismatch" }] });
      state.assignments = requested.map((a) => toAssignment(a.userId, a.alertPriority));
      return json(200, { data: state.assignments, meta: { traceId: "t" } });
    });
  }

  registerDetail(state.detail);
  // 기본 목록 경로(`GET /recipients`)는 `fakeServer.ts`가 `server.recipients`로 답합니다. 그 필드의 타입은 첫 값에서 정해져
  // `addressCheckRequiredAt`이 `null`뿐이라, 값이 있는 줄을 넣으려고 넓혀서 바꿉니다.
  (server as { recipients: unknown[] }).recipients = [
    {
      id: state.detail.id,
      recipientCode: state.detail.recipientCode,
      name: state.detail.name,
      status: state.detail.status,
      addressRegion: state.detail.addressRegion,
      careGroup: state.detail.careGroup,
      agencyId: state.detail.agencyId,
      serviceStartDate: state.detail.serviceStartDate,
      addressCheckRequiredAt: state.detail.addressCheckRequiredAt,
    },
  ];

  server.on("GET", "/agencies", () => json(200, { data: [AGENCY], meta: { traceId: "t", nextCursor: null } }));
  server.on("GET", "/users", ({ url }) => {
    const status = url.searchParams.get("status");
    const users = STAFF.filter((s) => !status || s.status === status).map(({ isAlertReachable: _r, ...user }) => user);
    return json(200, { data: users, meta: { traceId: "t", nextCursor: null } });
  });
  server.on("POST", "/recipients", ({ body }) => {
    const created = recipientDetail({
      ...(body as Partial<RecipientAdminDetail>),
      id: "00000000-0000-4000-8000-0000000000c9",
      recipientCode: "TEST-R09",
      status: "PREPARING",
      onlineDeviceCount: 0,
    });
    state.created = created;
    registerDetail(created);
    return json(201, { data: created, meta: { traceId: "t" } });
  });

  return state;
}
