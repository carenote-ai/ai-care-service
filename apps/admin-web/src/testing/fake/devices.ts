// 기기 화면(`AD-042` 기기 탭, `AD-043`, `AD-050`, 이슈 #94) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// #94 서버의 규칙 가운데 화면이 기대는 것만 흉내 냅니다: 발급·상태 조회·전체 목록·수정·폐기는 관리자만(403 `AUTH_ROLE_FORBIDDEN`),
// 등록 코드 원문은 발급 응답에만 있고, 폐기는 다시 불러도 처음 시각을 돌려줍니다. 본문 형식은 contracts로 검사합니다(틀리면 400).
import {
  DeviceRegistrationCodeCreateRequest,
  DeviceUpdateRequest,
  type AdminDeviceListItem,
  type DeviceListItem,
  type DeviceRegistrationCodeCreateResponse,
  type DeviceRegistrationCodeStatusResponse,
  type DeviceRevocationResponse,
} from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";
import { RECIPIENT_ID } from "./recipients";

/** 가짜 서버의 지금 시각. 화면의 시계와 일부러 다르게 둡니다(남은 시간은 서버 시각으로 세야 함). */
export const SERVER_NOW = "2026-12-10T03:00:00Z";
export const CODE_TTL_MS = 10 * 60_000;

const HEALTH: DeviceListItem["health"] = {
  connection: "OFFLINE",
  offlineReason: "NO_HEARTBEAT",
  offlineSince: null,
  lastHeartbeatAt: null,
  lastBatteryPct: null,
  lastIsCharging: null,
  lastTemperatureC: null,
  lastActualFps: null,
  lastMotionAt: null,
  appVersion: "0.0.0-test",
  warnings: [],
};

export function device(n: number, overrides: Partial<AdminDeviceListItem> = {}): AdminDeviceListItem {
  return {
    id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`,
    recipientId: RECIPIENT_ID,
    recipientCode: "TEST-R01",
    recipientName: "가상대상자01",
    location: "BEDROOM",
    label: `가상기기${String(n).padStart(2, "0")}`,
    status: "ACTIVE",
    registeredAt: "2026-12-09T01:30:00Z",
    revokedAt: null,
    health: HEALTH,
    isDemoModeAllowed: false,
    ...overrides,
  };
}

export interface DeviceFakeOptions {
  devices?: AdminDeviceListItem[];
  /** `GET /devices`의 한 쪽 개수. 넘으면 `nextCursor`를 줍니다. */
  pageSize?: number;
  /** 코드의 유효 시간(ms). 기본 10분 */
  ttlMs?: number;
  /** 이 ID의 기기는 폐기 요청에 404 */
  missingDeviceId?: string;
}

function fail(status: number, code: string, message: string) {
  return json(status, { error: { code, message, details: null, traceId: "00000000-0000-4000-8000-000000000000" } });
}

interface IssuedCode {
  codeId: string;
  code: string;
  recipientId: string;
  location: DeviceListItem["location"];
  label: string;
  expiresAt: string;
  status: DeviceRegistrationCodeStatusResponse["status"];
  deviceId: string | null;
}

/** 가짜 경로를 등록하고, 시험이 들여다보고 바꿀 상태를 돌려줍니다. */
export function installDeviceFakes(server: FakeServer, options: DeviceFakeOptions = {}) {
  const state = {
    devices: (options.devices ?? [device(1), device(2, { location: "LIVING_ROOM" })]).map((d) => ({ ...d })),
    codes: [] as IssuedCode[],
    /** 감지 기기가 그 코드로 등록을 마친 것처럼 만듭니다(#96의 `POST /devices`). */
    registerWith(codeId: string) {
      const code = state.codes.find((c) => c.codeId === codeId)!;
      const added = device(50 + state.devices.length, { recipientId: code.recipientId, location: code.location, label: code.label });
      state.devices.push(added);
      code.status = "USED";
      code.deviceId = added.id;
    },
    expire(codeId: string) {
      state.codes.find((c) => c.codeId === codeId)!.status = "EXPIRED";
    },
  };
  const pageSize = options.pageSize ?? 20;
  const ttlMs = options.ttlMs ?? CODE_TTL_MS;
  const adminOnly = (role: string) => (role === "ADMIN" ? null : fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));
  const itemOf = ({ recipientCode: _c, recipientName: _n, ...item }: AdminDeviceListItem): DeviceListItem => item;

  server.on("POST", `/recipients/${RECIPIENT_ID}/device-registration-codes`, ({ account, body }) => {
    const denied = adminOnly(account.role);
    if (denied) return denied;
    const parsedBody = DeviceRegistrationCodeCreateRequest.safeParse(body);
    if (!parsedBody.success) return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
    const n = state.codes.length + 1;
    const issued: IssuedCode = {
      codeId: `00000000-0000-4000-8000-0000000003${String(n).padStart(2, "0")}`,
      code: `test-only-registration-code-${n}`,
      recipientId: RECIPIENT_ID,
      location: parsedBody.data.location,
      label: parsedBody.data.label,
      expiresAt: new Date(Date.parse(SERVER_NOW) + ttlMs).toISOString(),
      status: "PENDING",
      deviceId: null,
    };
    state.codes.push(issued);
    server.on("GET", `/device-registration-codes/${issued.codeId}`, ({ account: who }) => {
      const blocked = adminOnly(who.role);
      if (blocked) return blocked;
      const registered = state.devices.find((d) => d.id === issued.deviceId);
      const data: DeviceRegistrationCodeStatusResponse = {
        codeId: issued.codeId,
        recipientId: issued.recipientId,
        status: issued.status,
        expiresAt: issued.expiresAt,
        usedAt: issued.status === "USED" ? SERVER_NOW : null,
        device: registered ? { id: registered.id, location: registered.location, label: registered.label } : null,
        serverTime: SERVER_NOW,
      };
      return json(200, { data, meta: { traceId: "t" } });
    });
    const data: DeviceRegistrationCodeCreateResponse = {
      codeId: issued.codeId,
      code: issued.code,
      location: issued.location,
      label: issued.label,
      expiresAt: issued.expiresAt,
      serverTime: SERVER_NOW,
    };
    return json(201, { data, meta: { traceId: "t" } });
  });

  server.on("GET", `/recipients/${RECIPIENT_ID}/devices`, () =>
    json(200, { data: state.devices.filter((d) => d.recipientId === RECIPIENT_ID).map(itemOf), meta: { traceId: "t", nextCursor: null } }),
  );

  server.on("GET", "/devices", ({ account, url }) => {
    const denied = adminOnly(account.role);
    if (denied) return denied;
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const page = state.devices.slice(start, start + pageSize);
    const next = start + pageSize < state.devices.length ? String(start + pageSize) : null;
    return json(200, { data: page, meta: { traceId: "t", nextCursor: next } });
  });

  for (const target of state.devices) {
    server.on("PATCH", `/devices/${target.id}`, ({ account, body }) => {
      const denied = adminOnly(account.role);
      if (denied) return denied;
      const parsedBody = DeviceUpdateRequest.safeParse(body);
      if (!parsedBody.success) return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
      Object.assign(target, parsedBody.data);
      return json(200, { data: itemOf(target), meta: { traceId: "t" } });
    });
    server.on("POST", `/devices/${target.id}/revocation`, ({ account }) => {
      const denied = adminOnly(account.role);
      if (denied) return denied;
      if (options.missingDeviceId === target.id) return fail(404, "NOT_FOUND", "없는 기기입니다.");
      if (target.status === "ACTIVE") {
        target.status = "REVOKED";
        target.revokedAt = SERVER_NOW;
      }
      const data: DeviceRevocationResponse = { id: target.id, status: "REVOKED", revokedAt: target.revokedAt! };
      return json(200, { data, meta: { traceId: "t" } });
    });
  }

  return state;
}
