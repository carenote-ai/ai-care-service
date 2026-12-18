// `GET /recipients/{id}`와 `/activity`·`/devices`의 가짜 응답(ST-040, #120). 값은 모두 가상입니다.
import {
  RecipientCreateRequest,
  RecipientUpdateRequest,
  type DashboardItem,
  type DeviceListItem,
  type DeviceRegistrationCodeCreateResponse,
  type DeviceRegistrationCodeStatusResponse,
  type ErrorCode,
  type RecipientActivity,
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

const ADMIN_ONLY_FIELDS = ["status", "agencyId", "isAddressCheckResolved"] as const;
const MOCK_AGENCY_ID = "40000000-0000-4000-8000-000000000001";

export function createManagedRecipientsMock(deps: ManagedRecipientsMockDeps) {
  let store: Map<string, RecipientDetail> | null = null;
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
  });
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
    async create(req: Request) {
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
      return deps.ok(created, 201);
    },
    async update(req: Request, recipientId: string) {
      const current = all().get(recipientId);
      if (!current) return deps.fail("RECIPIENT_NOT_ASSIGNED");
      const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (raw && ADMIN_ONLY_FIELDS.some((field) => raw[field] !== undefined)) return deps.fail("AUTH_ROLE_FORBIDDEN");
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
