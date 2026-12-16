// 보호자 탭(`AD-042`, 이슈 #119) 시험의 가짜 경로. #119 서버의 규칙 가운데 화면이 기대는 것만 흉내 냅니다:
// 코드 원문은 발급 응답에만 있고, 취소·연결 해제는 204, 이미 쓴 코드의 취소는 409 `REGISTRATION_CODE_USED`입니다.
import type { GuardianInviteListItem, RecipientGuardian } from "@ai-care/contracts";
import { error, json, type FakeServer } from "../fakeServer";
import { RECIPIENT_ID } from "./recipients";

export const ISSUED_CODE = "ABCD-EFGH-JKMN";
const uuid = (n: number) => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, "0")}`;

export const GUARDIAN: RecipientGuardian = { id: uuid(1), userId: uuid(2), name: "가상보호자01", relationship: "자녀", linkedAt: "2026-12-10T03:00:00Z" };

export function invite(n: number, overrides: Partial<GuardianInviteListItem> = {}): GuardianInviteListItem {
  return { id: uuid(10 + n), status: "PENDING", createdAt: "2026-12-11T03:00:00Z", expiresAt: "2026-12-14T03:00:00Z", usedAt: null, cancelledAt: null, ...overrides };
}

export function installGuardianFakes(server: FakeServer, options: { guardians?: RecipientGuardian[]; invites?: GuardianInviteListItem[]; usedMeanwhile?: boolean } = {}) {
  const state = { guardians: options.guardians ?? [GUARDIAN], invites: options.invites ?? [] };
  const list = (data: unknown[]) => json(200, { data, meta: { traceId: "t", nextCursor: null } });
  const onCancel = (item: GuardianInviteListItem) =>
    server.on("DELETE", `/guardian-invites/${item.id}`, () => {
      const status = options.usedMeanwhile ? "USED" : "CANCELLED";
      state.invites = state.invites.map((i) => (i.id === item.id ? { ...i, status } : i));
      return options.usedMeanwhile ? error(409, "REGISTRATION_CODE_USED", "이미 사용한 코드입니다.") : json(204, null);
    });

  server.on("GET", `/recipients/${RECIPIENT_ID}/guardians`, () => list(state.guardians));
  server.on("GET", `/recipients/${RECIPIENT_ID}/guardian-invites`, () => list(state.invites));
  server.on("POST", `/recipients/${RECIPIENT_ID}/guardian-invites`, () => {
    const created = invite(50);
    state.invites = [created, ...state.invites];
    onCancel(created);
    return json(201, { data: { inviteId: created.id, code: ISSUED_CODE, expiresAt: created.expiresAt }, meta: { traceId: "t" } });
  });
  state.invites.forEach(onCancel);
  for (const g of state.guardians) {
    server.on("DELETE", `/guardians/${g.id}`, () => {
      state.guardians = state.guardians.filter((x) => x.id !== g.id);
      return json(204, null);
    });
  }
  return state;
}
