// 로그인·내 정보 API의 요청·응답 모양.
// `packages/contracts`에 아직 이 형식이 없어(#82가 서버와 함께 contract PR로 올림) 명세 02 F-AUTH-04·05, 06 2-1에
// 적힌 필드만 여기에 둡니다. contracts에 올라오면 이 파일의 타입을 contracts의 것으로 바꿉니다(PR 본문 "중간발표 뒤 남은 조건").
import type { EscalationPhase, IncidentStatus, IncidentType, Role, Step, UserStatus } from "@ai-care/contracts";

export type TokenDelivery = "BODY" | "COOKIE";

/** `POST /auth/sessions` 요청. care-app은 `clientType`을 `CARE_APP`으로 보냅니다(부록 B 172번). */
export interface LoginRequest {
  loginId: string;
  password: string;
  clientType: "CARE_APP";
  tokenDelivery: TokenDelivery;
}

/** `POST /auth/sessions` 응답의 `data`. 갱신 토큰은 `BODY`일 때만 오고 `COOKIE`면 `null`입니다. */
export interface LoginResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string | null;
  refreshTokenExpiresAt: string;
  accountStatus: UserStatus;
  mustChangePassword: boolean;
}

/** `POST /auth/tokens` 응답의 `data`. 갱신 토큰 값은 바뀌지 않고 유효기간만 다시 잡힙니다. */
export interface RefreshResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt: string;
}

/** `GET /users/me` 응답의 `data`. */
export interface Me {
  id: string;
  name: string;
  role: Role;
  status: UserStatus;
  /** 소속 기관(`agency`, 규약 3-1) 이름. 없으면 `null`. 필드 이름은 #82가 contracts에 올릴 때 확정합니다. */
  agencyName: string | null;
  /** 1·2차로 배정돼 있는지. 로그아웃 확인 창을 거칠지 정합니다(F-AUTH-04 5번). */
  hasAlertAssignment: boolean;
}

/**
 * `GET /incidents/{incidentId}` 응답의 `data` 가운데 긴급 창(`ST-010`)이 쓰는 필드만(명세 06장 3-4).
 * `packages/contracts`에 사건 상세 형식이 아직 없어 로컬 타입으로 둡니다(#130이 서버와 함께 contract PR로 올림).
 * 보호자가 부르면 `cameras`·`chain`이 빠지고 `recipient`는 이름만 옵니다(응답에서 빠지므로 optional).
 */
export interface IncidentSummary {
  id: string;
  type: IncidentType;
  status: IncidentStatus;
  isTest: boolean;
  detectedAt: string;
  recipient: { id: string; name: string };
  cameras?: Array<{ deviceId: string; label: string; location: string; isTracking?: boolean }>;
  chain?: { step: Step | null; timer: EscalationPhase | null; dueAt: string | null };
}
