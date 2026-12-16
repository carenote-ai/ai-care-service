import { describe, expect, it } from "vitest";
import { isSensitiveKey, redact, REDACTED } from "./redact.js";

describe("redact", () => {
  it.each(["name", "phone", "address", "rrn", "token", "password", "authorization", "cookie", "prompt"])(
    "키 %s의 값을 가린다",
    (key) => {
      expect(redact({ [key]: "값" })).toEqual({ [key]: REDACTED });
    },
  );

  it.each(["accessToken", "fcmToken", "guardianPhone", "recipientName", "addressRegion", "deviceToken", "refresh_token", "userPassword", "llmPrompt"])(
    "이 낱말로 끝나는 키 %s의 값을 가린다",
    (key) => {
      expect(isSensitiveKey(key)).toBe(true);
    },
  );

  // 보안 파트 답(#308 B 235, 이슈 #641): 생년월일·이메일. 끝 낱말 비교는 대소문자를 가리지 않아 `reportEmail`·`adminEmail`도 잡힙니다.
  it.each(["birthDate", "birth_date", "email", "reportEmail", "adminEmail", "ADMINEMAIL", "BIRTHDATE"])(
    "생년월일·이메일 키 %s의 값을 가린다 (#641)",
    (key) => {
      expect(redact({ [key]: "값" })).toEqual({ [key]: REDACTED });
    },
  );

  it("관계없는 키는 가리지 않는다", () => {
    expect(redact({ incidentId: "a", userId: "b", statusCode: 200 })).toEqual({
      incidentId: "a",
      userId: "b",
      statusCode: 200,
    });
  });

  it("중첩된 객체와 배열 안의 민감한 키도 가리고 원본은 바꾸지 않는다", () => {
    const original = { list: [{ phone: "010-0000-0000", ok: 1 }], deep: { inner: { token: "t" } } };
    const result = redact(original);
    expect(result).toEqual({ list: [{ phone: REDACTED, ok: 1 }], deep: { inner: { token: REDACTED } } });
    expect(original.list[0]?.phone).toBe("010-0000-0000");
  });

  it("오류 객체는 종류와 코드만 남기고 메시지는 남기지 않는다", () => {
    expect(redact(new TypeError("깨짐: 010-1234-5678"))).toEqual({ errType: "TypeError" });
    const withCode = Object.assign(new Error("연결 실패"), { code: "ECONNREFUSED" });
    expect(redact(withCode)).toEqual({ errType: "Error", errCode: "ECONNREFUSED" });
  });
});
