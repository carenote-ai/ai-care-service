// 인증 API의 요청·응답 형식 (명세 02 F-AUTH-04·05, 06장 1·2-1, 부록 B 172·173·236·237번).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`):
// - 로그인 요청 `loginId`·`password`, 갱신 요청 `refreshToken` (07장 `users.login_id`, 06장 2-1 "갱신 토큰")
// - 로그인 응답의 계정 상태 `accountStatus`, `COOKIE` 방식의 `refreshToken: null`, `refreshTokenExpiresAt`
// - `GET /users/me`의 `agencyName`, `hasAlertAssignment`, `mustChangePassword`, `rejectedReason`(#86)
//
// 넣지 않은 것: 관리자 이메일 인증번호(`challengeId` 응답과 `POST /auth/sessions/challenges/…`, #164),
// 로그인 전 긴급 띠(`GET /incidents/{incidentId}/emergency-band`)는 `../notifications/index.ts`에 있습니다(#126).
// 쿠키 이름·속성, `X-Requested-With` 값, 토큰 수명은 보안 파트 검토 전이라 여기서 정하지 않습니다(부록 B 236·237번).
import { z } from "zod";
import { DateTime, Uuid } from "../common.js";
import { Role, UserStatus } from "../enums/index.js";

/** 어느 쪽 로그인인지 (부록 B 172번). admin-web은 `ADMIN`만, care-app은 `ADMIN`을 거부합니다(403 `AUTH_ROLE_FORBIDDEN`). */
export const ClientType = z.enum(["CARE_APP", "ADMIN_WEB"]);
export type ClientType = z.infer<typeof ClientType>;

/**
 * 갱신 토큰을 응답 본문(`BODY`)과 `HttpOnly` 쿠키(`COOKIE`) 중 어디로 줄지 (부록 B 236번, 보안 파트 검토).
 * 앱 셸은 `BODY`, 브라우저(PC의 care-app, admin-web)는 `COOKIE`입니다.
 */
export const TokenDelivery = z.enum(["BODY", "COOKIE"]);
export type TokenDelivery = z.infer<typeof TokenDelivery>;

// ── `POST /auth/sessions` 로그인 ──

/**
 * 로그인 요청 본문. `tokenDelivery`를 빼면 `BODY`입니다.
 * `ADMIN_WEB`은 `COOKIE`만 받으므로, admin-web은 `tokenDelivery: "COOKIE"`를 꼭 싣습니다(빼면 `BODY`가 되어 400).
 * 로그인 ID의 형식(이메일)은 가입(F-AUTH-01)에서 검사하고, 로그인에서는 빈 값만 거부합니다.
 */
export const LoginRequest = z
  .object({
    loginId: z.string().min(1),
    password: z.string().min(1),
    clientType: ClientType,
    tokenDelivery: TokenDelivery.default("BODY"),
  })
  .refine((body) => body.clientType !== "ADMIN_WEB" || body.tokenDelivery === "COOKIE", {
    path: ["tokenDelivery"],
    message: "ADMIN_WEB은 COOKIE만 씁니다.",
  });
/** 서버가 검증한 뒤의 값(`tokenDelivery`가 채워짐). */
export type LoginRequest = z.infer<typeof LoginRequest>;
/** 앱·웹이 보내는 값(`tokenDelivery` 선택). */
export type LoginRequestInput = z.input<typeof LoginRequest>;

/**
 * 로그인 응답의 `data`. 앱은 `accountStatus`와 `mustChangePassword`로 `CM-030`·`CM-011`·`CM-040`·역할별 홈 중 갈 곳을 정합니다.
 * `refreshToken`은 `BODY`일 때만 값이 있고, `COOKIE`면 `null`이며 갱신 토큰은 쿠키로만 갑니다.
 * 관리자의 `challengeId` 응답(F-AUTH-10)은 #164가 이 형식에 더합니다. 그 전에는 관리자도 이 응답을 받습니다.
 */
export const LoginResponse = z.looseObject({
  accessToken: z.string(),
  accessTokenExpiresAt: DateTime,
  refreshToken: z.string().nullable(),
  refreshTokenExpiresAt: DateTime,
  accountStatus: UserStatus,
  mustChangePassword: z.boolean(),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

// ── `POST /auth/tokens` 접근 토큰 갱신 ──

/**
 * 갱신 요청 본문. `BODY` 방식은 `refreshToken`을 싣고, `COOKIE` 방식은 본문 없이 쿠키로 부릅니다.
 * 본문이 없으면 서버는 `{}`로 읽습니다. 둘 다 없으면 401 `AUTH_TOKEN_INVALID`입니다.
 */
export const TokenRefreshRequest = z.object({
  refreshToken: z.string().min(1).nullish(),
});
export type TokenRefreshRequest = z.infer<typeof TokenRefreshRequest>;

/**
 * 갱신 응답의 `data` (부록 B 237·331번). 갱신할 때마다 갱신 토큰을 새 값으로 바꿉니다.
 * `refreshToken`은 본문(`BODY`)으로 부른 갱신에서 새 값이 생겼을 때만 값이 있습니다. 쿠키로 부르면 `null`이고 새 값은 쿠키로만 갑니다.
 * 직전 값이 유예 시간 안에 다시 온 경우(응답 유실 뒤 재시도, 동시 요청)에도 새 값을 만들지 않으므로 `null`입니다. 앱은 `null`이면 가진 값을 그대로 둡니다.
 */
export const TokenRefreshResponse = z.looseObject({
  accessToken: z.string(),
  accessTokenExpiresAt: DateTime,
  refreshToken: z.string().nullable(),
  refreshTokenExpiresAt: DateTime,
});
export type TokenRefreshResponse = z.infer<typeof TokenRefreshResponse>;

// ── `DELETE /auth/sessions/current` 로그아웃 ──

/**
 * 로그아웃 요청 본문 (부록 B 173번). `pushTokenId`가 있으면 그 기기의 푸시 토큰도 폐기하고, 없으면 갱신 토큰만 폐기합니다.
 * 본문이 없으면 서버는 `{}`로 읽습니다. 응답은 204(본문 없음)입니다(규약 5-2).
 */
export const LogoutRequest = z.object({
  pushTokenId: Uuid.nullish(),
});
export type LogoutRequest = z.infer<typeof LogoutRequest>;

// ── `GET /users/me` 내 정보 ──

/**
 * 내 정보 응답의 `data` (F-AUTH-05). 앱은 `role`과 `status`로 홈을 정합니다.
 * `mustChangePassword`는 쿠키로 이어 가는 세션(새로 고침)에서도 `CM-011` 고정을 지키려고 싣습니다.
 * 전화번호·주소·로그인 ID는 싣지 않습니다(필드는 허용 목록으로 고름).
 */
export const Me = z.looseObject({
  id: Uuid,
  name: z.string(),
  role: Role,
  status: UserStatus,
  /** 소속 기관(`agency`, 규약 3-1)의 이름. 소속 기관이 없으면 `null`. */
  agencyName: z.string().nullable(),
  /** 어느 대상자든 1·2차로 배정돼 있는지. 로그아웃 확인 창(F-AUTH-04 5번)을 띄울지 정합니다. */
  hasAlertAssignment: z.boolean(),
  /** 임시 비밀번호로 초기화된 상태(07장 `users.must_change_password`). `true`면 `CM-011`만 엽니다. */
  mustChangePassword: z.boolean(),
  /**
   * 반려 사유(`users.rejected_reason`). `REJECTED`일 때만 값이 있고 그 밖에는 `null`입니다. `CM-030`이 보여 줍니다(F-AUTH-02 4번).
   * 서버는 #86부터 항상 싣습니다. 옛 서버의 응답도 읽도록 선택으로 둡니다(회의1202 14번).
   */
  rejectedReason: z.string().nullable().optional(),
});
export type Me = z.infer<typeof Me>;
