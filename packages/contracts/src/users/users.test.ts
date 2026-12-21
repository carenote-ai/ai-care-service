import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgencyListItem, AgencyOption } from "../agencies/index.js";
import { Me } from "../auth/index.js";
import {
  CURRENT_TERMS_VERSION,
  ReapplicationRequest,
  SignupResponse,
  StaffSignupRequest,
  UserAbsenceRequest,
  UserAbsenceResponse,
  UserApprovalRequest,
  UserApprovalResponse,
  UserListItem,
} from "./index.js";

// 시험용 가상 값입니다. 실제 개인정보가 아닙니다.
const agencyId = randomUUID();
const signup = {
  loginId: "worker.test@example.com",
  password: "demo1234",
  name: "테스트 담당자",
  phone: "010-0000-0000",
  role: "CARE_WORKER",
  agencyId,
  termsVersion: CURRENT_TERMS_VERSION,
  isTermsAgreed: true,
  isPrivacyAgreed: true,
};

describe("담당자 가입 신청 `POST /users` (F-AUTH-01)", () => {
  it("모든 항목이 맞으면 받는다", () => {
    expect(StaffSignupRequest.parse(signup)).toEqual(signup);
  });

  it("역할 `ADMIN`·`GUARDIAN`·`RECIPIENT`는 받지 않는다(가입으로 역할을 올리지 못함)", () => {
    for (const role of ["ADMIN", "GUARDIAN", "RECIPIENT"]) {
      expect(StaffSignupRequest.safeParse({ ...signup, role }).success).toBe(false);
    }
    expect(StaffSignupRequest.safeParse({ ...signup, role: "SOCIAL_WORKER" }).success).toBe(true);
  });

  it("로그인 ID는 이메일 형식이어야 한다", () => {
    expect(StaffSignupRequest.safeParse({ ...signup, loginId: "not-an-email" }).success).toBe(false);
  });

  it("비밀번호는 8자 이상이고 영문·숫자를 모두 포함해야 한다", () => {
    expect(StaffSignupRequest.safeParse({ ...signup, password: "abc123" }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, password: "abcdefgh" }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, password: "12345678" }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, password: "Abcdefg1" }).success).toBe(true);
  });

  it("약관·개인정보 동의는 둘 다 `true`여야 한다", () => {
    expect(StaffSignupRequest.safeParse({ ...signup, isTermsAgreed: false }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, isPrivacyAgreed: undefined }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, termsVersion: "" }).success).toBe(false);
  });

  it("이름·전화번호가 비면 받지 않는다", () => {
    expect(StaffSignupRequest.safeParse({ ...signup, name: "  " }).success).toBe(false);
    expect(StaffSignupRequest.safeParse({ ...signup, phone: "" }).success).toBe(false);
  });
});

describe("재신청 `POST /users/me/reapplication`", () => {
  it("로그인 ID·비밀번호 없이 신청 항목만 받는다", () => {
    const body = Object.fromEntries(Object.entries(signup).filter(([key]) => key !== "loginId" && key !== "password"));
    expect(ReapplicationRequest.parse(body)).toEqual(body);
    expect(ReapplicationRequest.parse(signup)).not.toHaveProperty("password");
    expect(ReapplicationRequest.safeParse({ ...body, role: "ADMIN" }).success).toBe(false);
  });
});

describe("가입 응답", () => {
  it("`PENDING`만 준다", () => {
    expect(SignupResponse.parse({ id: randomUUID(), status: "PENDING" }).status).toBe("PENDING");
    expect(SignupResponse.safeParse({ id: randomUUID(), status: "ACTIVE" }).success).toBe(false);
  });
});

describe("승인·반려 `POST /users/{userId}/approval` (F-AUTH-02)", () => {
  it("승인은 담당자 역할을 확정한다. `ADMIN`으로는 승인하지 못한다", () => {
    expect(UserApprovalRequest.parse({ decision: "APPROVE", role: "SOCIAL_WORKER" })).toEqual({ decision: "APPROVE", role: "SOCIAL_WORKER" });
    expect(UserApprovalRequest.safeParse({ decision: "APPROVE", role: "ADMIN" }).success).toBe(false);
    expect(UserApprovalRequest.safeParse({ decision: "APPROVE" }).success).toBe(false);
  });

  it("반려는 사유가 필수다", () => {
    expect(UserApprovalRequest.parse({ decision: "REJECT", reason: "소속 기관 확인 필요" })).toEqual({ decision: "REJECT", reason: "소속 기관 확인 필요" });
    expect(UserApprovalRequest.safeParse({ decision: "REJECT", reason: " " }).success).toBe(false);
    expect(UserApprovalRequest.safeParse({ decision: "REJECT" }).success).toBe(false);
    expect(UserApprovalRequest.safeParse({ decision: "HOLD" }).success).toBe(false);
  });

  it("응답은 승인이면 `approvedAt`, 반려면 `rejectedReason`이 있다", () => {
    const id = randomUUID();
    expect(
      UserApprovalResponse.safeParse({ id, status: "ACTIVE", role: "CARE_WORKER", approvedAt: "2026-12-10T09:00:00+09:00", rejectedReason: null }).success,
    ).toBe(true);
    expect(UserApprovalResponse.safeParse({ id, status: "REJECTED", role: "CARE_WORKER", approvedAt: null, rejectedReason: "사유" }).success).toBe(true);
    expect(UserApprovalResponse.safeParse({ id, status: "PENDING", role: "CARE_WORKER", approvedAt: null, rejectedReason: null }).success).toBe(false);
  });
});

describe("목록·내 정보에 더한 필드", () => {
  it("`appliedAt`·`rejectedReason`이 없는 옛 응답도 읽는다", () => {
    const item = { id: randomUUID(), name: "테스트", role: "CARE_WORKER", status: "PENDING", agencyId };
    expect(UserListItem.safeParse(item).success).toBe(true);
    expect(UserListItem.safeParse({ ...item, appliedAt: "2026-12-10T09:00:00+09:00" }).success).toBe(true);
    const me = { id: randomUUID(), name: "테스트", role: "CARE_WORKER", status: "REJECTED", agencyName: null, hasAlertAssignment: false, mustChangePassword: false };
    expect(Me.safeParse(me).success).toBe(true);
    expect(Me.parse({ ...me, rejectedReason: "사유" }).rejectedReason).toBe("사유");
  });
});

describe("기관 목록 `GET /agencies`", () => {
  it("인증 없는 항목은 ID와 이름, 관리자 항목은 전체다", () => {
    expect(AgencyOption.safeParse({ id: agencyId, name: "테스트 기관" }).success).toBe(true);
    expect(AgencyOption.safeParse({ name: "테스트 기관" }).success).toBe(false);
    expect(
      AgencyListItem.safeParse({ id: agencyId, sido: "서울특별시", sigungu: "테스트구", name: "테스트 기관", reportEmail: "agency@example.com", phone: "02-000-0000" })
        .success,
    ).toBe(true);
  });
});

describe("담당자 부재 `/users/me/absence` (F-RCP-06)", () => {
  const startsAt = "2026-12-20T09:00:00+09:00";
  const endsAt = "2026-12-22T18:00:00+09:00";

  it("시작보다 뒤에 끝나는 기간은 받는다", () => {
    expect(UserAbsenceRequest.parse({ startsAt, endsAt })).toEqual({ startsAt, endsAt });
  });

  it("끝이 시작보다 앞서거나 같으면 받지 않는다(400 `VALIDATION_FAILED`)", () => {
    expect(UserAbsenceRequest.safeParse({ startsAt: endsAt, endsAt: startsAt }).success).toBe(false);
    expect(UserAbsenceRequest.safeParse({ startsAt, endsAt: startsAt }).success).toBe(false);
  });

  it("오프셋 없는 시각은 받지 않는다", () => {
    expect(UserAbsenceRequest.safeParse({ startsAt: "2026-12-20T09:00:00", endsAt }).success).toBe(false);
  });

  it("조회 응답은 부재가 없으면 `null`이다", () => {
    expect(UserAbsenceResponse.parse(null)).toBeNull();
    expect(UserAbsenceResponse.parse({ startsAt, endsAt, isActive: false })).toEqual({ startsAt, endsAt, isActive: false });
  });
});
