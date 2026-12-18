import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SIMULATOR_DEVICE_ID, SIMULATOR_PHONE_ID, SIMULATOR_PHONE_TOKEN_ID, SIMULATOR_TOKEN_ID } from "./defaults.js";
import { isLoopbackUrl, resolveDeviceToken, resolveRecipientPhoneToken, signDeviceToken, signRecipientPhoneToken, TokenError } from "./token.js";

const SECRET = "test-secret-not-a-real-key";
const base = { deviceId: SIMULATOR_DEVICE_ID, tokenId: SIMULATOR_TOKEN_ID, apiUrl: "http://localhost:3000" };

const decode = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("기기 토큰 만들기", () => {
  it("서버의 기기 토큰 형식(JWT HS256, sub·jti·typ=DEVICE, 만료 없음)으로 서명한다", () => {
    const token = signDeviceToken({ deviceId: SIMULATOR_DEVICE_ID, tokenId: SIMULATOR_TOKEN_ID }, SECRET);
    const [header, payload, signature] = token.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "HS256", typ: "JWT" });
    expect(decode(payload)).toEqual({ sub: SIMULATOR_DEVICE_ID, jti: SIMULATOR_TOKEN_ID, typ: "DEVICE" });
    expect(signature).toBe(createHmac("sha256", SECRET).update(`${header}.${payload}`).digest().toString("base64url"));
  });

  it("서명 키가 다르면 서명도 다르다", () => {
    const claims = { deviceId: SIMULATOR_DEVICE_ID, tokenId: SIMULATOR_TOKEN_ID };
    expect(signDeviceToken(claims, SECRET)).not.toBe(signDeviceToken(claims, `${SECRET}-other`));
  });
});

describe("이 컴퓨터를 가리키는 주소", () => {
  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000", "https://api.localhost"])("%s는 로컬이다", (url) => {
    expect(isLoopbackUrl(url)).toBe(true);
  });

  it.each(["https://api.example.com", "http://10.0.0.5:3000", "http://localhost.example.com", "http://127.0.0.1.example.com", "not a url", ""])(
    "%s는 로컬이 아니다",
    (url) => {
      expect(isLoopbackUrl(url)).toBe(false);
    },
  );
});

describe("기기 토큰 정하기", () => {
  it("명령 인자 → 환경변수 → 로컬 서명 순서로 쓴다", () => {
    expect(resolveDeviceToken({ ...base, tokenArgument: "from-arg", tokenEnvironment: "from-env", secret: SECRET })).toEqual({ token: "from-arg", source: "ARGUMENT" });
    expect(resolveDeviceToken({ ...base, tokenEnvironment: "from-env", secret: SECRET })).toEqual({ token: "from-env", source: "ENVIRONMENT" });
    const local = resolveDeviceToken({ ...base, secret: SECRET });
    expect(local.source).toBe("LOCAL_SIGNED");
    expect(local.token).toBe(signDeviceToken({ deviceId: base.deviceId, tokenId: base.tokenId }, SECRET));
  });

  it("로컬이 아닌 주소(운영 서버 등)에서는 서명 키가 있어도 토큰을 만들지 않는다", () => {
    for (const apiUrl of ["https://api.example.com", "http://10.0.0.5:3000", "http://localhost.example.com"]) {
      expect(() => resolveDeviceToken({ ...base, apiUrl, secret: SECRET })).toThrow(TokenError);
    }
  });

  it("로컬이 아닌 주소에서도 직접 받은 토큰은 쓴다", () => {
    expect(resolveDeviceToken({ ...base, apiUrl: "https://api.example.com", tokenEnvironment: "from-env" }).source).toBe("ENVIRONMENT");
  });

  it("서명 키가 없으면 토큰을 직접 넘기라고 안내한다", () => {
    expect(() => resolveDeviceToken(base)).toThrow(/--token/);
  });

  it("오류 문장에 서명 키와 토큰 값을 넣지 않는다", () => {
    let message = "";
    try {
      resolveDeviceToken({ ...base, apiUrl: "https://api.example.com", secret: SECRET });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(SECRET);
  });
});

describe("대상자 폰 토큰 (#170)", () => {
  const phone = { recipientDeviceId: SIMULATOR_PHONE_ID, tokenId: SIMULATOR_PHONE_TOKEN_ID, apiUrl: "http://localhost:3000" };

  it("서버의 대상자 폰 토큰 형식(sub·jti·typ=RECIPIENT_DEVICE, 만료 없음)으로 서명한다", () => {
    const token = signRecipientPhoneToken({ recipientDeviceId: SIMULATOR_PHONE_ID, tokenId: SIMULATOR_PHONE_TOKEN_ID }, SECRET);
    const [header, payload] = token.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "HS256", typ: "JWT" });
    expect(decode(payload)).toEqual({ sub: SIMULATOR_PHONE_ID, jti: SIMULATOR_PHONE_TOKEN_ID, typ: "RECIPIENT_DEVICE" });
  });

  it("인자 → 환경변수 → 로컬 서명 순서이고, 로컬이 아닌 주소에는 서명하지 않으며 오류에 토큰을 넣지 않는다", () => {
    expect(resolveRecipientPhoneToken({ ...phone, tokenArgument: "a", tokenEnvironment: "b", secret: SECRET }).source).toBe("ARGUMENT");
    expect(resolveRecipientPhoneToken({ ...phone, tokenEnvironment: "b", secret: SECRET }).source).toBe("ENVIRONMENT");
    expect(resolveRecipientPhoneToken({ ...phone, secret: SECRET }).source).toBe("LOCAL_SIGNED");
    expect(() => resolveRecipientPhoneToken({ ...phone, apiUrl: "https://api.example.com", secret: SECRET })).toThrow(TokenError);
    expect(() => resolveRecipientPhoneToken({ ...phone })).toThrow(/AUTH_JWT_SECRET/);
    try {
      resolveRecipientPhoneToken({ ...phone, apiUrl: "https://api.example.com", secret: SECRET });
    } catch (error) {
      expect(String(error)).not.toContain(SECRET);
    }
  });
});
