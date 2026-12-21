// `ST-040`의 관리 동작 mock (#958): 보호자 다섯 경로(배정된 사회복지사), 대상자 폰 세 경로와 감지 폰 수정·폐기(배정된 생활지원사).
// 서버와 같이 역할이 다르면 403 `AUTH_ROLE_FORBIDDEN`, 이 mock이 모르는 대상자·대상이면 403 `RECIPIENT_NOT_ASSIGNED`입니다.
import {
  DeviceUpdateRequest,
  type DeviceListItem,
  type ErrorCode,
  type GuardianInviteListItem,
  type RecipientDeviceListItem,
  type RecipientGuardian,
  type Role,
} from "@ai-care/contracts";

export interface RecipientManageMockDeps {
  ok: (data: unknown, status?: number) => Response;
  fail: (code: ErrorCode, details?: unknown) => Response;
  now: () => Date;
  /** 로그인한 사람의 역할. 토큰이 틀리면 그 오류 응답 */
  roleOf: (req: Request) => Role | Response;
  /** 이 mock에서 배정된 대상자인지 */
  isAssigned: (recipientId: string) => boolean;
}

/** 감지 폰 수정·폐기를 기억하는 칸. `GET /recipients/{id}/devices`가 이 값을 덮어 씁니다. */
type DeviceChange = Partial<Pick<DeviceListItem, "location" | "label" | "status" | "revokedAt">> & { recipientId: string };

/** 처음 연결된 보호자 한 명(가상). 보호자 탭 시험이 씁니다. */
const SEED_GUARDIAN = { userId: "40000000-0000-4000-8000-000000000001", name: "가상보호자", relationship: "자녀", linkedAt: "2026-12-01T09:00:00+09:00" } as const;

export function createRecipientManageMock(deps: RecipientManageMockDeps) {
  const guardians = new Map<string, RecipientGuardian[]>();
  const invites = new Map<string, Array<GuardianInviteListItem & { recipientId: string }>>();
  const phones = new Map<string, RecipientDeviceListItem[]>();
  const deviceChanges = new Map<string, DeviceChange>();
  /** 기기 ID → 대상자. mock 기기 목록을 돌려줄 때 기록합니다(수정·폐기 요청에는 기기 ID만 옵니다). */
  const deviceOwner = new Map<string, string>();
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const iso = () => deps.now().toISOString();

  const guardiansOf = (recipientId: string) => {
    if (!guardians.has(recipientId)) guardians.set(recipientId, [{ ...SEED_GUARDIAN, id: nextId("41000000") }]);
    return guardians.get(recipientId)!;
  };
  const invitesOf = (recipientId: string) => invites.get(recipientId) ?? invites.set(recipientId, []).get(recipientId)!;
  const phonesOf = (recipientId: string) => phones.get(recipientId) ?? phones.set(recipientId, []).get(recipientId)!;

  /** 역할과 배정을 봅니다. 통과하면 `null`입니다. */
  function guard(req: Request, role: Role, recipientId: string | null): Response | null {
    const actual = deps.roleOf(req);
    if (actual instanceof Response) return actual;
    if (actual !== role) return deps.fail("AUTH_ROLE_FORBIDDEN");
    return recipientId !== null && deps.isAssigned(recipientId) ? null : deps.fail("RECIPIENT_NOT_ASSIGNED");
  }

  function findInvite(inviteId: string) {
    for (const list of invites.values()) {
      const found = list.find((i) => i.id === inviteId);
      if (found) return found;
    }
    return null;
  }
  function findGuardian(guardianId: string) {
    for (const [recipientId, list] of guardians) {
      const found = list.find((g) => g.id === guardianId);
      if (found) return { recipientId, guardian: found };
    }
    return null;
  }
  function findPhone(phoneId: string) {
    for (const list of phones.values()) {
      const found = list.find((p) => p.id === phoneId);
      if (found) return found;
    }
    return null;
  }

  function applyDevices(devices: DeviceListItem[]): DeviceListItem[] {
    return devices.map((d) => {
      deviceOwner.set(d.id, d.recipientId);
      const change = deviceChanges.get(d.id);
      return change && change.recipientId === d.recipientId ? { ...d, ...change } : d;
    });
  }

  const publicInvite = ({ recipientId: _r, ...invite }: GuardianInviteListItem & { recipientId: string }): GuardianInviteListItem => (void _r, invite);

  return {
    /** 감지 폰 목록에 수정·폐기를 반영합니다. */
    applyDevices,

    async route(req: Request, path: string, devicesOf: (recipientId: string) => DeviceListItem[]): Promise<Response | null> {
      const m = (re: RegExp) => re.exec(path)?.slice(1).map(decodeURIComponent) ?? null;

      // ── 보호자 (사회복지사) ─────────────────────────────────────────
      let p = m(/^\/recipients\/([^/]+)\/guardians$/);
      if (p && req.method === "GET") return guard(req, "SOCIAL_WORKER", p[0]!) ?? deps.ok(guardiansOf(p[0]!));
      p = m(/^\/recipients\/([^/]+)\/guardian-invites$/);
      if (p && req.method === "GET") return guard(req, "SOCIAL_WORKER", p[0]!) ?? deps.ok(invitesOf(p[0]!).map(publicInvite));
      if (p && req.method === "POST") {
        const denied = guard(req, "SOCIAL_WORKER", p[0]!);
        if (denied) return denied;
        const expiresAt = new Date(deps.now().getTime() + 72 * 3_600_000).toISOString();
        const invite = { id: nextId("42000000"), recipientId: p[0]!, status: "PENDING" as const, createdAt: iso(), expiresAt, usedAt: null, cancelledAt: null };
        invitesOf(p[0]!).unshift(invite);
        return deps.ok({ inviteId: invite.id, code: `ABCD-${String(seq).padStart(4, "0")}`, expiresAt }, 201);
      }
      p = m(/^\/guardian-invites\/([^/]+)$/);
      if (p && req.method === "DELETE") {
        const invite = findInvite(p[0]!);
        const denied = guard(req, "SOCIAL_WORKER", invite?.recipientId ?? null);
        if (denied) return denied;
        if (invite!.status === "USED") return deps.fail("REGISTRATION_CODE_USED");
        Object.assign(invite!, { status: "CANCELLED", cancelledAt: iso() });
        return new Response(null, { status: 204 });
      }
      p = m(/^\/guardians\/([^/]+)$/);
      if (p && req.method === "DELETE") {
        const found = findGuardian(p[0]!);
        const denied = guard(req, "SOCIAL_WORKER", found?.recipientId ?? null);
        if (denied) return denied;
        guardians.set(found!.recipientId, guardiansOf(found!.recipientId).filter((g) => g.id !== p![0]));
        return new Response(null, { status: 204 });
      }

      // ── 대상자 폰 (생활지원사) ───────────────────────────────────────
      p = m(/^\/recipients\/([^/]+)\/recipient-devices$/);
      if (p && req.method === "GET") return guard(req, "CARE_WORKER", p[0]!) ?? deps.ok(phonesOf(p[0]!));
      p = m(/^\/recipients\/([^/]+)\/recipient-registration-codes$/);
      if (p && req.method === "POST") {
        const denied = guard(req, "CARE_WORKER", p[0]!);
        if (denied) return denied;
        const serverTime = deps.now();
        return deps.ok({ codeId: nextId("43000000"), code: "MOCKCODE2345", expiresAt: new Date(serverTime.getTime() + 10 * 60_000).toISOString(), serverTime: serverTime.toISOString() }, 201);
      }
      p = m(/^\/recipient-devices\/([^/]+)\/revocation$/);
      if (p && req.method === "POST") {
        const phone = findPhone(p[0]!);
        const denied = guard(req, "CARE_WORKER", phone?.recipientId ?? null);
        if (denied) return denied;
        if (phone!.status === "ACTIVE") Object.assign(phone!, { status: "REVOKED", revokedAt: iso() });
        return deps.ok({ id: phone!.id, status: "REVOKED", revokedAt: phone!.revokedAt });
      }

      // ── 감지 폰 수정·폐기 (생활지원사) ───────────────────────────────
      p = m(/^\/devices\/([^/]+)(\/revocation)?$/);
      if (p && (req.method === "PATCH" || (req.method === "POST" && p[1] === "/revocation"))) {
        const actual = deps.roleOf(req);
        if (actual instanceof Response) return actual;
        if (actual !== "CARE_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
        const body = req.method === "PATCH" ? ((await req.json().catch(() => null)) as Record<string, unknown> | null) : null;
        if (body && body.isDemoModeAllowed !== undefined) return deps.fail("AUTH_ROLE_FORBIDDEN");
        const deviceId = p[0]!;
        const recipientId = deviceOwner.get(deviceId);
        if (recipientId === undefined || !deps.isAssigned(recipientId)) return deps.fail("RECIPIENT_NOT_ASSIGNED");
        const current = applyDevices(devicesOf(recipientId)).find((d) => d.id === deviceId);
        if (!current) return deps.fail("RECIPIENT_NOT_ASSIGNED");
        if (req.method === "POST") {
          if (current.status === "ACTIVE") deviceChanges.set(current.id, { ...deviceChanges.get(current.id), recipientId, status: "REVOKED", revokedAt: iso() });
          const after = applyDevices(devicesOf(recipientId)).find((d) => d.id === current.id)!;
          return deps.ok({ id: after.id, status: "REVOKED", revokedAt: after.revokedAt });
        }
        const parsed = DeviceUpdateRequest.safeParse(body);
        if (!parsed.success) return deps.fail("VALIDATION_FAILED", { fields: [] });
        if (current.status !== "ACTIVE") return deps.fail("RESOURCE_NOT_FOUND");
        deviceChanges.set(current.id, {
          ...deviceChanges.get(current.id),
          recipientId,
          ...(parsed.data.location ? { location: parsed.data.location } : {}),
          ...(parsed.data.label ? { label: parsed.data.label } : {}),
        });
        return deps.ok(applyDevices(devicesOf(recipientId)).find((d) => d.id === current.id));
      }
      return null;
    },

    /** 시험용: 대상자 폰 하나를 등록된 것으로 둡니다. */
    addPhone(recipientId: string): RecipientDeviceListItem {
      const phone: RecipientDeviceListItem = {
        id: nextId("44000000"),
        recipientId,
        status: "ACTIVE",
        registeredAt: iso(),
        revokedAt: null,
        appVersion: "1.0.0",
        lastSeenAt: null,
      };
      phonesOf(recipientId).unshift(phone);
      return phone;
    },
  };
}
