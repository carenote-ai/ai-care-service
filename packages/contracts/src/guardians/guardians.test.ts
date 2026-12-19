import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CURRENT_TERMS_VERSION, GuardianSignupRequest, GuardianSignupResponse, SignupRequest } from "../users/index.js";
import {
  formatGuardianInviteCode,
  GuardianInviteCode,
  GuardianInviteCreateResponse,
  GuardianInviteListItem,
  GuardianLinkRequest,
  GuardianLinkResponse,
  normalizeGuardianInviteCode,
  RecipientGuardian,
} from "./index.js";

// 시험용 가상 값입니다. 실제 개인정보가 아닙니다.
const signup = {
  role: "GUARDIAN",
  inviteCode: "ABCD-EFGH-JKMN",
  loginId: "guardian.test@example.com",
  password: "demo1234",
  name: "테스트 보호자",
  phone: "010-0000-0000",
  relationship: "자녀",
  termsVersion: CURRENT_TERMS_VERSION,
  isTermsAgreed: true,
  isPrivacyAgreed: true,
};
const staff = { ...signup, role: "CARE_WORKER", agencyId: randomUUID(), inviteCode: undefined, relationship: undefined };

/** 400 `VALIDATION_FAILED`의 필드 이름이 되는 첫 경로 */
const fieldsOf = (body: unknown) => SignupRequest.safeParse(body).error?.issues.map((issue) => String(issue.path[0]));

describe("초대 코드 모양", () => {
  it("소문자·빈칸·`-`를 정리해 12자로 받는다", () => {
    for (const input of ["ABCD-EFGH-JKMN", "abcdefghjkmn", " abcd efgh jkmn "]) {
      expect(GuardianInviteCode.parse(input)).toBe("ABCDEFGHJKMN");
    }
  });

  it("길이가 다르거나 쓰지 않는 글자가 있으면 거절한다", () => {
    for (const input of ["", "ABCD-EFGH", "ABCD-EFGH-JKMNP", "ABCD-EFGH-JKM0", "ABCD-EFGH-JKMI", "가".repeat(12), "A".repeat(1000)]) {
      expect(GuardianInviteCode.safeParse(input).success, input).toBe(false);
    }
  });

  it("보이는 모양과 저장하는 모양을 오간다", () => {
    expect(formatGuardianInviteCode("ABCDEFGHJKMN")).toBe("ABCD-EFGH-JKMN");
    expect(normalizeGuardianInviteCode(formatGuardianInviteCode("ABCDEFGHJKMN"))).toBe("ABCDEFGHJKMN");
  });
});

describe("보호자 가입 `POST /users` (F-AUTH-03)", () => {
  it("모든 항목이 맞으면 보호자 본문으로 받고 코드를 정리한다", () => {
    expect(SignupRequest.parse(signup)).toEqual({ ...signup, inviteCode: "ABCDEFGHJKMN" });
  });

  it("코드 없이 `role: GUARDIAN`이면 `inviteCode` 칸의 오류다", () => {
    expect(fieldsOf({ ...signup, inviteCode: undefined })).toEqual(["inviteCode"]);
  });

  it("관계와 두 동의는 필수다", () => {
    expect(fieldsOf({ ...signup, relationship: " ", isTermsAgreed: false, isPrivacyAgreed: undefined })?.sort()).toEqual(["isPrivacyAgreed", "isTermsAgreed", "relationship"]);
  });

  it("담당자 신청은 그대로 받고, 초대 코드를 함께 보내면 거절한다", () => {
    expect(SignupRequest.parse(staff)).toMatchObject({ role: "CARE_WORKER", agencyId: staff.agencyId });
    expect(fieldsOf({ ...staff, inviteCode: signup.inviteCode })).toEqual(["inviteCode"]);
  });

  it("`ADMIN`·`RECIPIENT`나 역할이 없는 본문은 `role` 칸의 오류다", () => {
    for (const role of ["ADMIN", "RECIPIENT", undefined]) expect(fieldsOf({ ...signup, role })).toEqual(["role"]);
  });

  it("모르는 필드(상태·대상자 ID)는 버린다", () => {
    const parsed = GuardianSignupRequest.parse({ ...signup, status: "ACTIVE", recipientId: randomUUID() });
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(signup).sort());
  });

  it("응답의 상태는 `ACTIVE`뿐이다", () => {
    expect(GuardianSignupResponse.safeParse({ id: randomUUID(), status: "ACTIVE" }).success).toBe(true);
    expect(GuardianSignupResponse.safeParse({ id: randomUUID(), status: "PENDING" }).success).toBe(false);
  });
});

describe("관리자 응답 (F-RCP-04)", () => {
  const at = "2026-12-16T10:00:00+09:00";

  it("발급 응답은 코드와 만료 시각을 담는다", () => {
    const body = { inviteId: randomUUID(), code: "ABCD-EFGH-JKMN", expiresAt: at };
    expect(GuardianInviteCreateResponse.parse(body)).toEqual(body);
  });

  it("목록 항목에 코드·해시 칸과 보호자 전화번호 칸이 없다", () => {
    expect(Object.keys(GuardianInviteListItem.shape)).toEqual(["id", "status", "createdAt", "expiresAt", "usedAt", "cancelledAt"]);
    expect(Object.keys(RecipientGuardian.shape)).toEqual(["id", "userId", "name", "relationship", "linkedAt"]);
  });
});

describe("보호자 추가 연결 `POST /guardians` (F-AUTH-03, `GD-040`)", () => {
  const link = { inviteCode: "abcd efgh-jkmn", relationship: " 자녀 " };
  const linkFields = (body: unknown) => GuardianLinkRequest.safeParse(body).error?.issues.map((issue) => String(issue.path[0]));

  it("코드와 관계를 정리해 받는다", () => {
    expect(GuardianLinkRequest.parse(link)).toEqual({ inviteCode: "ABCDEFGHJKMN", relationship: "자녀" });
  });

  it("코드 모양이 다르거나 관계가 비면 그 칸의 오류다", () => {
    expect(linkFields({ ...link, inviteCode: "ABCD-EFGH" })).toEqual(["inviteCode"]);
    expect(linkFields({ ...link, inviteCode: undefined })).toEqual(["inviteCode"]);
    expect(linkFields({ ...link, relationship: " " })).toEqual(["relationship"]);
  });

  it("모르는 필드(대상자 ID·보호자 ID)는 버린다", () => {
    const parsed = GuardianLinkRequest.parse({ ...link, recipientId: randomUUID(), userId: randomUUID() });
    expect(Object.keys(parsed).sort()).toEqual(["inviteCode", "relationship"]);
  });

  it("응답은 연결 ID와 대상자 ID만 담는다", () => {
    const body = { id: randomUUID(), recipientId: randomUUID() };
    expect(GuardianLinkResponse.parse(body)).toEqual(body);
    expect(Object.keys(GuardianLinkResponse.shape)).toEqual(["id", "recipientId"]);
  });
});
