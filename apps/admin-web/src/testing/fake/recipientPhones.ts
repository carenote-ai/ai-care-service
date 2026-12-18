// 대상자 폰 탭(`AD-042`, 이슈 #169) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// #169 서버의 규칙 가운데 화면이 기대는 것만 흉내 냅니다: 발급·현황·끊기는 관리자만(403 `AUTH_ROLE_FORBIDDEN`),
// 등록 코드 원문은 발급 응답에만 있고, 끊기는 다시 불러도 처음 시각을 돌려줍니다.
import type { RecipientDeviceListItem, RecipientDeviceRevocationResponse, RecipientRegistrationCodeCreateResponse } from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";
import { RECIPIENT_ID } from "./recipients";

export const PHONE_SERVER_NOW = "2026-12-17T03:00:00Z";
export const PHONE_CODE_TTL_MS = 10 * 60_000;

export function phone(n: number, overrides: Partial<RecipientDeviceListItem> = {}): RecipientDeviceListItem {
  return {
    id: `00000000-0000-4000-8000-0000000004${String(n).padStart(2, "0")}`,
    recipientId: RECIPIENT_ID,
    status: "ACTIVE",
    registeredAt: "2026-12-16T01:30:00Z",
    revokedAt: null,
    appVersion: "1.0.0",
    lastSeenAt: null,
    ...overrides,
  };
}

function fail(status: number, code: string, message: string) {
  return json(status, { error: { code, message, details: null, traceId: "00000000-0000-4000-8000-000000000000" } });
}

export interface PhoneFakeOptions {
  phones?: RecipientDeviceListItem[];
  /** 코드의 유효 시간(ms). 기본 10분 */
  ttlMs?: number;
}

export function installRecipientPhoneFakes(server: FakeServer, options: PhoneFakeOptions = {}) {
  let watchRegister: (target: RecipientDeviceListItem) => void = () => undefined;
  const state = {
    phones: (options.phones ?? []).map((p) => ({ ...p })),
    issuedCodes: 0,
    /** 대상자 폰이 QR을 찍어 등록을 마친 것처럼 만듭니다(`POST /recipient-devices`). */
    register() {
      const added = phone(50 + state.phones.length, { registeredAt: PHONE_SERVER_NOW });
      state.phones.unshift(added);
      watchRegister(added);
      return added;
    },
  };
  const ttlMs = options.ttlMs ?? PHONE_CODE_TTL_MS;
  const adminOnly = (role: string) => (role === "ADMIN" ? null : fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));

  server.on("POST", `/recipients/${RECIPIENT_ID}/recipient-registration-codes`, ({ account }) => {
    const denied = adminOnly(account.role);
    if (denied) return denied;
    state.issuedCodes += 1;
    const data: RecipientRegistrationCodeCreateResponse = {
      codeId: `00000000-0000-4000-8000-0000000005${String(state.issuedCodes).padStart(2, "0")}`,
      code: `test-only-recipient-code-${state.issuedCodes}`,
      expiresAt: new Date(Date.parse(PHONE_SERVER_NOW) + ttlMs).toISOString(),
      serverTime: PHONE_SERVER_NOW,
    };
    return json(201, { data, meta: { traceId: "t" } });
  });

  server.on("GET", `/recipients/${RECIPIENT_ID}/recipient-devices`, ({ account }) => {
    const denied = adminOnly(account.role);
    if (denied) return denied;
    return json(200, { data: state.phones, meta: { traceId: "t", nextCursor: null } });
  });

  /** 가짜 서버는 경로가 정확히 같아야 하므로 폰마다 끊기 경로를 등록합니다. */
  function watchRevocation(target: RecipientDeviceListItem) {
    server.on("POST", `/recipient-devices/${target.id}/revocation`, ({ account }) => {
      const denied = adminOnly(account.role);
      if (denied) return denied;
      if (target.status === "ACTIVE") {
        target.status = "REVOKED";
        target.revokedAt = PHONE_SERVER_NOW;
      }
      const data: RecipientDeviceRevocationResponse = { id: target.id, status: "REVOKED", revokedAt: target.revokedAt! };
      return json(200, { data, meta: { traceId: "t" } });
    });
  }
  state.phones.forEach(watchRevocation);
  watchRegister = watchRevocation;

  return state;
}
