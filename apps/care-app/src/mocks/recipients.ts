// `GET /recipients/{id}`와 `/activity`·`/devices`의 가짜 응답(ST-040, #120). 값은 모두 가상입니다.
import {
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  RecipientUpdateRequest,
  type ActivationMissing,
  type AssignableStaffItem,
  type DashboardItem,
  type DeviceListItem,
  type DeviceRegistrationCodeCreateResponse,
  type DeviceRegistrationCodeStatusResponse,
  type ErrorCode,
  type RecipientActivity,
  type RecipientAssignment,
  type RecipientDetail,
  type RecipientListItem,
  type RecipientStaffDetail,
} from "@ai-care/contracts";

export function mockRecipientDetail(item: DashboardItem): RecipientStaffDetail {
  return {
    id: item.id,
    recipientCode: "RC-TEST01",
    name: item.name,
    age: 81,
    gender: "여",
    careGroup: "GENERAL",
    status: "ACTIVE",
    level: item.level,
    phone: "010-0000-0001",
    assignees: [{ userId: "20000000-0000-4000-8000-000000000001", name: "가상담당자", role: "CARE_WORKER", alertPriority: 1 }],
  };
}

/** 운영 준비 중인 가상 대상자(`CW-010` "운영 준비 중" 구역, `ST-040` 체크리스트, #956). 배정된 담당자 한 명이 알림을 받을 수 없습니다. */
export const MOCK_PREPARING_RECIPIENT_ID = "10000000-0000-4000-8000-0000000000a1";
const PREPARING_MISSING: NonNullable<DashboardItem["activationMissing"]> = ["ONLINE_DEVICE", "ALERT_UNREACHABLE"];

export function mockPreparingItems(): DashboardItem[] {
  return [
    {
      id: MOCK_PREPARING_RECIPIENT_ID,
      name: "준비중어르신",
      level: "NORMAL",
      badges: [],
      lastMotionAt: null,
      hasVisitLogToday: false,
      devices: { total: 0, offline: 0, tooDark: 0 },
      activeIncident: null,
      activationMissing: [...PREPARING_MISSING],
    },
  ];
}

export function mockPreparingDetail(): RecipientStaffDetail {
  const [item] = mockPreparingItems();
  return { ...mockRecipientDetail(item!), recipientCode: "RC-TEST02", status: "PREPARING", activationMissing: [...PREPARING_MISSING] };
}

export function mockPreparingAssignments() {
  return [
    { userId: "20000000-0000-4000-8000-000000000001", name: "가상담당자", role: "CARE_WORKER" as const, alertPriority: 1 as const, isAlertReachable: true },
    { userId: "20000000-0000-4000-8000-000000000002", name: "알림꺼짐담당자", role: "CARE_WORKER" as const, alertPriority: 2 as const, isAlertReachable: false },
  ];
}

/** 날짜마다 다른 값: 오늘은 서 있음 65분, 다른 날짜는 10분. 3시는 끊김 */
export function mockRecipientActivity(today: string, date: string): RecipientActivity {
  const isToday = date === today;
  return {
    date,
    postureMinutes: { standing: isToday ? 65 : 10, sitting: 120, lying: 30, absent: 5 },
    cameras: [{ deviceId: "30000000-0000-4000-8000-000000000001", location: "BEDROOM", label: "안방", activeMinutes: 90 }],
    hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, activityIndex: hour === 9 ? 0.5 : null, isDisconnected: hour === 3 })),
  };
}

/** 온라인, 끊김(배터리 부족·오래 끊김), 인증 실패, 폐기 기기 하나씩 */
export function mockRecipientDevices(recipientId: string): DeviceListItem[] {
  const healthy: DeviceListItem["health"] = {
    connection: "ONLINE",
    offlineReason: null,
    offlineSince: null,
    lastHeartbeatAt: "2026-12-16T09:00:00+09:00",
    lastBatteryPct: 88,
    lastIsCharging: true,
    lastTemperatureC: 31,
    lastActualFps: 10,
    lastMotionAt: null,
    appVersion: "1.0.0",
    warnings: [],
  };
  const device = (n: number, location: DeviceListItem["location"], label: string, health: Partial<DeviceListItem["health"]> = {}): DeviceListItem => ({
    id: `30000000-0000-4000-8000-00000000000${n}`,
    recipientId,
    location,
    label,
    status: "ACTIVE",
    registeredAt: "2026-12-01T09:00:00+09:00",
    revokedAt: null,
    health: { ...healthy, ...health },
    isDemoModeAllowed: false,
  });
  return [
    device(1, "BEDROOM", "안방"),
    device(2, "LIVING_ROOM", "창가", {
      connection: "OFFLINE",
      offlineReason: "NO_HEARTBEAT",
      offlineSince: "2026-12-16T07:00:00+09:00",
      lastHeartbeatAt: "2026-12-16T07:00:00+09:00",
      lastBatteryPct: 12,
      lastIsCharging: false,
      warnings: ["LOW_BATTERY", "OFFLINE_ESCALATED"],
    }),
    device(3, "ENTRANCE", "입구", { connection: "OFFLINE", offlineReason: "AUTH_FAILED", offlineSince: "2026-12-16T08:00:00+09:00" }),
    { ...device(4, "KITCHEN", "예전 폰", { connection: "OFFLINE", offlineReason: "NO_HEARTBEAT" }), status: "REVOKED", revokedAt: "2026-12-10T09:00:00+09:00" },
  ];
}

const MOCK_CODE_TTL_MS = 10 * 60_000;

/** 등록 코드 발급의 가짜 응답. 코드는 가상 값입니다. */
export function mockRegistrationCode(codeId: string, now: Date): DeviceRegistrationCodeCreateResponse {
  return {
    codeId,
    code: "TEST-CODE-ONLY-0000000000000000000000000000",
    location: "KITCHEN",
    label: "주방 입구",
    expiresAt: new Date(now.getTime() + MOCK_CODE_TTL_MS).toISOString(),
    serverTime: now.toISOString(),
  };
}

export function mockRegistrationStatus(codeId: string, now: Date): DeviceRegistrationCodeStatusResponse {
  return {
    codeId,
    recipientId: "10000000-0000-4000-8000-000000000001",
    status: "PENDING",
    expiresAt: new Date(now.getTime() + MOCK_CODE_TTL_MS).toISOString(),
    usedAt: null,
    device: null,
    serverTime: now.toISOString(),
  };
}

// ── 사회복지사의 대상자 목록·등록·수정(SW-050·SW-051, #485, 명세 부록 B 352번) ──
// 서버처럼 상세 주소·비상연락망·생활환경·기저질환은 받아 두기만 하고 응답에 싣지 않습니다. 값은 모두 가상입니다.

export interface ManagedRecipientsMockDeps {
  ok: (data: unknown, status?: number) => Response;
  fail: (code: ErrorCode, details?: unknown) => Response;
  /** 처음 목록: 대시보드에 있는 대상자(배정된 운영 중 대상자) */
  seed: () => DashboardItem[];
}

/** 사회복지사가 보내면 403인 항목. 상태는 운영 종료(`INACTIVE`)만 열려 있어 따로 봅니다(서버와 같음, #958). */
const ADMIN_ONLY_FIELDS = ["agencyId", "isAddressCheckResolved"] as const;

/** 사회복지사의 대상자 관리 mock이 아는 로그인 사용자 */
export interface ManagedActor {
  id: string;
  name: string;
}

/** 배정 후보(`SW-052`, #957)에 늘 함께 나오는 같은 기관 담당자. 한 명은 알림을 받을 수 없습니다. 값은 모두 가상입니다. */
export const MOCK_ASSIGNABLE_STAFF: readonly AssignableStaffItem[] = [
  { userId: "20000000-0000-4000-8000-0000000000c1", name: "가상생활지원사", role: "CARE_WORKER", isAlertReachable: true },
  { userId: "20000000-0000-4000-8000-0000000000c2", name: "알림꺼짐생활지원사", role: "CARE_WORKER", isAlertReachable: false },
  { userId: "20000000-0000-4000-8000-0000000000c3", name: "가상사회복지사", role: "SOCIAL_WORKER", isAlertReachable: true },
];
const MOCK_AGENCY_ID = "40000000-0000-4000-8000-000000000001";

export function createManagedRecipientsMock(deps: ManagedRecipientsMockDeps) {
  let store: Map<string, RecipientDetail> | null = null;
  /** 이 mock에서 등록·배정한 대상자의 배정. 처음 목록(대시보드 대상자)은 없어서 기존 배정 응답을 씁니다. */
  const assignments = new Map<string, RecipientAssignment[]>();
  let seq = 0;
  const all = () => {
    if (!store) {
      store = new Map(
        deps.seed().map((item, index) => [
          item.id,
          {
            id: item.id,
            recipientCode: `RC-TEST${String(index + 1).padStart(2, "0")}`,
            name: item.name,
            status: "ACTIVE",
            addressRegion: "가상시 가상동",
            careGroup: "GENERAL",
            agencyId: MOCK_AGENCY_ID,
            serviceStartDate: "2026-12-01",
            addressCheckRequiredAt: null,
            birthDate: "1945-03-02",
            gender: "F",
            benefitType: "BASIC",
            isSpecializedSupport: false,
            phone: "010-0000-0001",
            sleepStart: "22:00",
            sleepEnd: "06:00",
            collectionConsentedAt: "2026-12-01T00:00:00+09:00",
            healthConsentedAt: "2026-12-01T00:00:00+09:00",
            liveVideoConsentedAt: null,
            isGuardianAlertEnabled: false,
            onlineDeviceCount: 1,
          } satisfies RecipientDetail,
        ]),
      );
    }
    return store;
  };
  /** 준비 중 대상자의 못 채운 조건(서버 계산을 흉내 냄). 감지 폰은 이 mock에서 켜지지 않습니다. */
  const missingOf = (d: RecipientDetail): ActivationMissing[] => {
    const assigned = assignments.get(d.id) ?? [];
    const priorities = assigned.filter((a) => a.alertPriority !== null);
    const missing: ActivationMissing[] = [];
    if (priorities.length < 2 || !assigned.some((a) => a.role === "SOCIAL_WORKER")) missing.push("ASSIGNMENT");
    if (d.collectionConsentedAt === null) missing.push("COLLECTION_CONSENT");
    if (d.healthConsentedAt === null) missing.push("HEALTH_CONSENT");
    missing.push("ONLINE_DEVICE");
    if (priorities.some((a) => !a.isAlertReachable)) missing.push("ALERT_UNREACHABLE");
    return missing;
  };
  const listItem = (d: RecipientDetail): RecipientListItem => ({
    id: d.id,
    recipientCode: d.recipientCode,
    name: d.name,
    status: d.status,
    addressRegion: d.addressRegion,
    careGroup: d.careGroup,
    agencyId: d.agencyId,
    serviceStartDate: d.serviceStartDate,
    addressCheckRequiredAt: null,
    ...(d.status === "PREPARING" ? { activationMissing: missingOf(d) } : {}),
  });
  const staffOf = (actor: ManagedActor): AssignableStaffItem[] => [
    { userId: actor.id, name: actor.name, role: "SOCIAL_WORKER", isAlertReachable: true },
    ...MOCK_ASSIGNABLE_STAFF.filter((s) => s.userId !== actor.id),
  ];
  type WriteOnlyKey = "addressDetail" | "emergencyContacts" | "livingNotes" | "healthNotes" | "agencyId";
  /** 쓰기 전용 값은 응답에 싣지 않으므로 여기서 버립니다. */
  function writable<T extends Partial<Record<WriteOnlyKey, unknown>>>(body: T): Omit<T, WriteOnlyKey> {
    const { addressDetail: _a, emergencyContacts: _e, livingNotes: _l, healthNotes: _h, agencyId: _g, ...rest } = body;
    void [_a, _e, _l, _h, _g];
    return rest;
  }

  return {
    list: () => deps.ok([...all().values()].map(listItem)),
    editView(recipientId: string) {
      const found = all().get(recipientId);
      return found ? deps.ok(found) : deps.fail("RECIPIENT_NOT_ASSIGNED");
    },
    /** 이 mock이 아는 대상자인지(등록했거나 처음 목록에 있음) */
    has: (recipientId: string) => all().has(recipientId),
    /** `ST-040`용 담당자 상세. 이 mock에서 등록한 대상자에만 씁니다. */
    staffDetail(recipientId: string): RecipientStaffDetail | null {
      const d = all().get(recipientId);
      if (!d || !assignments.has(recipientId)) return null;
      return {
        id: d.id,
        recipientCode: d.recipientCode,
        name: d.name,
        age: 81,
        gender: d.gender === "M" ? "남" : "여",
        careGroup: d.careGroup,
        status: d.status,
        level: "NORMAL",
        phone: d.phone,
        assignees: (assignments.get(recipientId) ?? []).map((a) => ({ userId: a.userId, name: a.name, role: a.role, alertPriority: a.alertPriority })),
        ...(d.status === "PREPARING" ? { activationMissing: missingOf(d) } : {}),
      };
    },
    /** `GET /recipients/{id}/assignments`. 이 mock에서 배정한 대상자가 아니면 `null`(기존 응답을 씀). */
    assignmentsOf: (recipientId: string) => assignments.get(recipientId) ?? null,
    /** `GET /recipients/{id}/assignable-staff` (#957). 전화번호·이메일은 없습니다. */
    assignableStaff(recipientId: string, actor: ManagedActor) {
      return all().has(recipientId) ? deps.ok(staffOf(actor)) : deps.fail("RECIPIENT_NOT_ASSIGNED");
    },
    /** `PUT /recipients/{id}/assignments` (#957). 자신을 빼면 400 `self_required`, 1·2차가 없으면 400입니다. */
    async replaceAssignments(req: Request, recipientId: string, actor: ManagedActor) {
      if (!all().has(recipientId)) return deps.fail("RECIPIENT_NOT_ASSIGNED");
      const parsed = RecipientAssignmentsReplaceRequest.safeParse(await req.json().catch(() => null));
      if (!parsed.success) {
        return deps.fail("VALIDATION_FAILED", { fields: parsed.error.issues.map((i) => ({ field: i.path.map(String).join("."), reason: i.code })) });
      }
      const requested = parsed.data.assignments;
      const ids = requested.map((a) => a.userId);
      if (new Set(ids).size !== ids.length) return deps.fail("ASSIGNMENT_CONFLICT");
      if (!ids.includes(actor.id)) return deps.fail("VALIDATION_FAILED", { assignments: "self_required" });
      const fields = [
        ...(requested.some((a) => a.alertPriority === 1) ? [] : [{ field: "assignments", reason: "primary_required" }]),
        ...(requested.some((a) => a.alertPriority === 2) ? [] : [{ field: "assignments", reason: "secondary_required" }]),
      ];
      if (fields.length > 0) return deps.fail("VALIDATION_FAILED", { fields });
      const staff = new Map(staffOf(actor).map((s) => [s.userId, s]));
      if (ids.some((id) => !staff.has(id))) return deps.fail("VALIDATION_FAILED", { fields: [{ field: "assignments", reason: "user_not_assignable" }] });
      const saved: RecipientAssignment[] = [...requested]
        .sort((a, b) => (a.alertPriority ?? 3) - (b.alertPriority ?? 3))
        .map((a) => {
          const s = staff.get(a.userId)!;
          return { userId: s.userId, name: s.name, role: s.role, alertPriority: a.alertPriority, isAlertReachable: s.isAlertReachable };
        });
      assignments.set(recipientId, saved);
      return deps.ok(saved);
    },
    async create(req: Request, actor: ManagedActor) {
      const parsed = RecipientCreateRequest.safeParse(await req.json().catch(() => null));
      if (!parsed.success) {
        return deps.fail("VALIDATION_FAILED", { fields: parsed.error.issues.map((i) => ({ field: i.path.map(String).join("."), reason: i.code })) });
      }
      seq += 1;
      const id = `60000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const { phone, collectionConsentedAt, healthConsentedAt, liveVideoConsentedAt, ...rest } = writable(parsed.data);
      const created: RecipientDetail = {
        ...rest,
        id,
        recipientCode: `RC-NEW${String(seq).padStart(3, "0")}`,
        status: "PREPARING",
        agencyId: MOCK_AGENCY_ID,
        addressCheckRequiredAt: null,
        phone: phone ?? null,
        collectionConsentedAt: collectionConsentedAt ?? null,
        healthConsentedAt: healthConsentedAt ?? null,
        liveVideoConsentedAt: liveVideoConsentedAt ?? null,
        onlineDeviceCount: 0,
      };
      all().set(id, created);
      // 서버처럼 등록한 사회복지사를 같은 트랜잭션에서 배정합니다(1·2차 없음).
      assignments.set(id, [{ userId: actor.id, name: actor.name, role: "SOCIAL_WORKER", alertPriority: null, isAlertReachable: true }]);
      return deps.ok(created, 201);
    },
    async update(req: Request, recipientId: string) {
      const current = all().get(recipientId);
      if (!current) return deps.fail("RECIPIENT_NOT_ASSIGNED");
      const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (raw && (ADMIN_ONLY_FIELDS.some((field) => raw[field] !== undefined) || (raw.status !== undefined && raw.status !== "INACTIVE"))) {
        return deps.fail("AUTH_ROLE_FORBIDDEN");
      }
      const parsed = RecipientUpdateRequest.safeParse(raw);
      if (!parsed.success) {
        return deps.fail("VALIDATION_FAILED", { fields: parsed.error.issues.map((i) => ({ field: i.path.map(String).join("."), reason: i.code })) });
      }
      const changes = Object.fromEntries(Object.entries(writable(parsed.data)).filter(([, value]) => value !== undefined));
      const updated = { ...current, ...changes } as RecipientDetail;
      all().set(recipientId, updated);
      return deps.ok(updated);
    },
  };
}
