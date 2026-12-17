// `GET /recipients/{id}`와 `/activity`·`/devices`의 가짜 응답(ST-040, #120). 값은 모두 가상입니다.
import type { DashboardItem, DeviceListItem, DeviceRegistrationCodeCreateResponse, DeviceRegistrationCodeStatusResponse, RecipientActivity, RecipientStaffDetail } from "@ai-care/contracts";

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
