import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readRepoFile, section, tableRows, without } from "../test-helpers.js";
import { ClientType, LoginRequest, LoginResponse, LogoutRequest, Me, TokenDelivery, TokenRefreshRequest, TokenRefreshResponse } from "./index.js";

const at = "2026-12-08T14:32:41+09:00";
// 시험용 가짜 값. 실제 계정·토큰이 아닙니다.
const login = { loginId: "test-cw01@example.com", password: "test-password-1", clientType: "CARE_APP" } as const;
const loginResponse = {
  accessToken: "test-access-token",
  accessTokenExpiresAt: at,
  refreshToken: "test-refresh-token",
  refreshTokenExpiresAt: "2027-01-07T14:32:41+09:00",
  accountStatus: "ACTIVE",
  mustChangePassword: false,
};
const me = {
  id: randomUUID(),
  name: "가상지원사01",
  role: "CARE_WORKER",
  status: "ACTIVE",
  agencyName: "가상기관",
  hasAlertAssignment: true,
  mustChangePassword: false,
};

describe("로그인 요청 POST /auth/sessions (F-AUTH-04, 부록 B 172·236번)", () => {
  it("tokenDelivery를 빼면 BODY다", () => {
    expect(LoginRequest.parse(login).tokenDelivery).toBe("BODY");
    expect(LoginRequest.parse({ ...login, tokenDelivery: "COOKIE" }).tokenDelivery).toBe("COOKIE");
  });

  it("clientType은 CARE_APP·ADMIN_WEB만 받는다", () => {
    expect(LoginRequest.safeParse(without(login, "clientType")).success).toBe(false);
    expect(LoginRequest.safeParse({ ...login, clientType: "DETECTOR" }).success).toBe(false);
  });

  it("ADMIN_WEB은 COOKIE만 받는다", () => {
    const admin = { ...login, clientType: "ADMIN_WEB" } as const;
    expect(LoginRequest.safeParse({ ...admin, tokenDelivery: "COOKIE" }).success).toBe(true);
    const body = LoginRequest.safeParse({ ...admin, tokenDelivery: "BODY" });
    expect(body.success).toBe(false);
    expect(body.error?.issues[0]?.path).toEqual(["tokenDelivery"]);
    expect(LoginRequest.safeParse(admin).success).toBe(false);
  });

  it("로그인 ID와 비밀번호는 비어 있으면 거부한다", () => {
    expect(LoginRequest.safeParse({ ...login, loginId: "" }).success).toBe(false);
    expect(LoginRequest.safeParse({ ...login, password: "" }).success).toBe(false);
  });
});

describe("로그인 응답", () => {
  it("BODY는 갱신 토큰을 싣고, COOKIE는 null이다", () => {
    expect(LoginResponse.safeParse(loginResponse).success).toBe(true);
    expect(LoginResponse.safeParse({ ...loginResponse, refreshToken: null }).success).toBe(true);
    expect(LoginResponse.safeParse(without(loginResponse, "refreshToken")).success).toBe(false);
  });

  it("계정 상태와 mustChangePassword가 있어야 한다", () => {
    expect(LoginResponse.safeParse(without(loginResponse, "accountStatus")).success).toBe(false);
    expect(LoginResponse.safeParse(without(loginResponse, "mustChangePassword")).success).toBe(false);
    expect(LoginResponse.safeParse({ ...loginResponse, accountStatus: "DELETED" }).success).toBe(false);
  });

  it("시각은 오프셋을 붙인 ISO 8601이다", () => {
    expect(LoginResponse.safeParse({ ...loginResponse, accessTokenExpiresAt: "2026-12-08 14:32" }).success).toBe(false);
  });
});

describe("갱신 POST /auth/tokens (부록 B 237·331번)", () => {
  it("BODY 방식은 refreshToken을 싣고, COOKIE 방식은 빈 본문이다", () => {
    expect(TokenRefreshRequest.safeParse({ refreshToken: "test-refresh-token" }).success).toBe(true);
    expect(TokenRefreshRequest.safeParse({}).success).toBe(true);
    expect(TokenRefreshRequest.safeParse({ refreshToken: "" }).success).toBe(false);
  });

  it("응답은 accessToken·accessTokenExpiresAt·refreshToken·refreshTokenExpiresAt이다", () => {
    expect(Object.keys(TokenRefreshResponse.shape)).toEqual(["accessToken", "accessTokenExpiresAt", "refreshToken", "refreshTokenExpiresAt"]);
    expect(TokenRefreshResponse.safeParse(loginResponse).success).toBe(true);
  });

  it("새 갱신 토큰은 본문 방식에서만 값이 있고, 쿠키 방식·유예 시간 안 재시도는 null이다", () => {
    expect(TokenRefreshResponse.safeParse({ ...loginResponse, refreshToken: null }).success).toBe(true);
    expect(TokenRefreshResponse.safeParse(without(loginResponse, "refreshToken")).success).toBe(false);
  });
});

describe("로그아웃 DELETE /auth/sessions/current (부록 B 173번)", () => {
  it("pushTokenId는 선택이고 UUID다", () => {
    expect(LogoutRequest.safeParse({}).success).toBe(true);
    expect(LogoutRequest.safeParse({ pushTokenId: randomUUID() }).success).toBe(true);
    expect(LogoutRequest.safeParse({ pushTokenId: "push-1" }).success).toBe(false);
  });
});

describe("내 정보 GET /users/me (F-AUTH-05)", () => {
  it("역할·상태·기관 이름·배정 여부·mustChangePassword를 싣는다", () => {
    expect(Me.safeParse(me).success).toBe(true);
    expect(Me.safeParse({ ...me, agencyName: null }).success).toBe(true);
    for (const key of ["agencyName", "hasAlertAssignment", "mustChangePassword"] as const) {
      expect(Me.safeParse(without(me, key)).success, key).toBe(false);
    }
  });

  it("전화번호·주소·로그인 ID·비밀번호 필드가 없다", () => {
    const keys = Object.keys(Me.shape);
    for (const forbidden of ["phone", "address", "loginId", "password", "passwordHash"]) expect(keys).not.toContain(forbidden);
  });
});

describe("명세 06장 2-1과 같다", () => {
  const rows = tableRows(section(readRepoFile("docs", "02-requirements", "상세_기능_명세서", "06_API_메시지.md"), "2-1. 계정·인증"));
  const summary = (method: string, path: string): string => {
    const row = rows.find(([m, p]) => m === method && p === `\`${path}\``);
    if (!row) throw new Error(`${method} ${path} 행이 없습니다`);
    return row[4] ?? "";
  };

  it("네 경로가 모두 있다", () => {
    for (const [method, path] of [
      ["POST", "/auth/sessions"],
      ["POST", "/auth/tokens"],
      ["DELETE", "/auth/sessions/current"],
      ["GET", "/users/me"],
    ]) {
      expect(() => summary(method as string, path as string)).not.toThrow();
    }
  });

  it("로그인의 clientType·tokenDelivery 값과 mustChangePassword", () => {
    const text = summary("POST", "/auth/sessions");
    expect(text).toContain(`\`clientType\`(${ClientType.options.map((v) => `\`${v}\``).join("·")})`);
    expect(text).toContain(`\`tokenDelivery\`(${TokenDelivery.options.map((v) => `\`${v}\``).join("·")}, 기본 \`BODY\``);
    expect(text).toContain("`mustChangePassword`");
  });

  it("갱신 응답 필드", () => {
    const text = summary("POST", "/auth/tokens");
    expect(text).toContain(`응답 ${Object.keys(TokenRefreshResponse.shape).map((k) => `\`${k}\``).join(", ")}`);
  });

  it("로그아웃의 pushTokenId", () => {
    expect(summary("DELETE", "/auth/sessions/current")).toContain("`pushTokenId`(선택)");
  });
});
