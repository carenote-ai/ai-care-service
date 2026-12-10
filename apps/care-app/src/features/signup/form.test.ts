import { describe, expect, it } from "vitest";
import { ApiError, NetworkError, type Me } from "../../api/index.js";
import { EMPTY_SIGNUP_FORM, reapplyInitialValues, serverErrorOf, validateSignupForm } from "./form.js";

const filled = {
  ...EMPTY_SIGNUP_FORM,
  name: " 가상○○ ",
  loginId: " signup-test@example.com ",
  password: "fakepass12",
  passwordConfirm: "fakepass12",
  phone: "010-0000-0000",
  role: "CARE_WORKER" as const,
  agencyId: "40000000-0000-4000-8000-000000000001",
  isTermsAgreed: true,
  isPrivacyAgreed: true,
};

describe("validateSignupForm (contracts 스키마로 검사)", () => {
  it("맞는 값이면 서버 본문을 만들고 앞뒤 공백을 지우며 약관 버전을 싣는다", () => {
    const result = validateSignupForm(filled, "signup");
    expect(result.ok && result.signup).toMatchObject({ name: "가상○○", loginId: "signup-test@example.com", termsVersion: "v1" });
    expect(result.ok && result.signup && "passwordConfirm" in result.signup).toBe(false);
  });

  it("재신청 본문에는 로그인 ID·비밀번호가 없다", () => {
    const result = validateSignupForm({ ...filled, loginId: "", password: "", passwordConfirm: "" }, "reapply");
    expect(result.ok).toBe(true);
    expect(result.ok && result.reapply && Object.keys(result.reapply).sort()).toEqual(
      ["agencyId", "isPrivacyAgreed", "isTermsAgreed", "name", "phone", "role", "termsVersion"].sort(),
    );
  });

  it("동의하지 않으면 두 동의 칸에 각각 오류", () => {
    const result = validateSignupForm({ ...filled, isTermsAgreed: false, isPrivacyAgreed: false }, "signup");
    expect(!result.ok && Object.keys(result.errors).sort()).toEqual(["isPrivacyAgreed", "isTermsAgreed"]);
  });
});

describe("serverErrorOf", () => {
  it("409 USER_LOGIN_ID_TAKEN은 로그인 ID 칸 오류", () => {
    expect(serverErrorOf(new ApiError("USER_LOGIN_ID_TAKEN", "이미 쓰고 있는 아이디입니다.", 409, null, "t"))).toEqual({
      fields: { loginId: "이미 사용 중인 로그인 ID입니다" },
      message: null,
    });
  });

  it("400 VALIDATION_FAILED는 필드별 오류로, 없는 기관은 다시 고르라고 한다", () => {
    const error = new ApiError(
      "VALIDATION_FAILED",
      "입력값을 확인해 주세요.",
      400,
      { fields: [{ field: "agencyId", reason: "not_found" }, { field: "password", reason: "too_small" }] },
      "t",
    );
    expect(serverErrorOf(error)).toEqual({
      fields: { agencyId: "소속 기관을 다시 골라 주세요.", password: "비밀번호는 8자 이상, 영문과 숫자를 모두 넣어 주세요." },
      message: null,
    });
  });

  it("모르는 필드뿐인 VALIDATION_FAILED, 상태 충돌, 연결 실패는 폼 위 안내", () => {
    const unknown = new ApiError("VALIDATION_FAILED", "", 400, { fields: [{ field: "termsVersion", reason: "too_big" }] }, "t");
    expect(serverErrorOf(unknown)).toEqual({ fields: {}, message: "입력값을 확인해 주세요." });
    expect(serverErrorOf(new ApiError("USER_STATUS_CONFLICT", "", 409, { status: "PENDING" }, "t")).message).toContain("이미 처리된 가입 신청");
    expect(serverErrorOf(new NetworkError()).message).toBe("서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
  });
});

describe("reapplyInitialValues", () => {
  const me: Me = {
    id: "00000000-0000-4000-8000-000000000099",
    name: "가상○○",
    role: "SOCIAL_WORKER",
    status: "REJECTED",
    agencyName: "시범 기관",
    hasAlertAssignment: false,
    rejectedReason: "사유",
  };

  it("이름·역할·같은 이름의 기관을 채우고 전화번호·동의는 비운다", () => {
    const values = reapplyInitialValues(me, [{ id: "a", name: "시범 기관" }, { id: "b", name: "다른 기관" }]);
    expect(values).toMatchObject({ name: "가상○○", role: "SOCIAL_WORKER", agencyId: "a", phone: "", isTermsAgreed: false, isPrivacyAgreed: false });
  });

  it("같은 이름의 기관이 둘이면 기관을 비운다", () => {
    expect(reapplyInitialValues(me, [{ id: "a", name: "시범 기관" }, { id: "b", name: "시범 기관" }]).agencyId).toBe("");
  });
});
