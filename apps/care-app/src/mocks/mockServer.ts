// #82 로그인 서버가 붙기 전까지 `fetch`를 대신하는 mock 서버.
// `packages/contracts`의 응답 봉투 `{ data, meta }`·`{ error }`와 오류 코드를 그대로 따라 서버 응답처럼 돌려줍니다.
// 그래서 앱의 `src/api`는 mock일 때와 서버일 때 코드가 같고, 통합할 때 이 폴더와 `main.tsx`의 연결 한 줄만 빼면 됩니다.
import {
  ERRORS,
  type ActionType,
  type CloseMethod,
  type ErrorCode,
  type EscalationPhase,
  type FcmNotificationData,
  type IncidentStatus,
  type IncidentType,
} from "@ai-care/contracts";
import type { IncidentDetail, IncidentSummary, LoginRequest, Me } from "../api/index.js";
import type { PushSource } from "../push/index.js";
import type { IncidentUpdate, RealtimeSource } from "../realtime/index.js";
import { MOCK_ACCOUNTS, MOCK_HOME_SUMMARY, MOCK_LOCK_RETRY_AFTER_SEC, mockDashboard, type MockAccount } from "./fixtures.js";

export interface MockServerOptions {
  /** 접근 토큰이 살아 있는 시간(초). 실제 값은 서버의 `auth.access_token_ttl_min`입니다. */
  accessTokenTtlSec: number;
  /** 갱신 토큰이 살아 있는 시간(초). 실제 값은 `auth.refresh_token_ttl_day`입니다. */
  refreshTokenTtlSec: number;
  /** 쿠키 방식의 갱신 토큰 보관 자리. 브라우저가 쿠키를 들고 있는 것을 흉내 냅니다. */
  cookieJar?: CookieJar;
  /**
   * 서버가 가진 갱신 토큰 표를 어디에 둘지. 브라우저를 새로 고치면 mock 서버도 새로 만들어지므로,
   * 새로 고침 뒤에도 로그인이 이어지게 하려면 표를 저장소에 둡니다. 없으면 메모리에만 둡니다.
   */
  persistence?: Persistence;
  now?: () => Date;
}

export interface Persistence {
  read(): string | null;
  write(value: string): void;
}

export function createMemoryPersistence(): Persistence {
  let value: string | null = null;
  return { read: () => value, write: (v) => (value = v) };
}

/** mock 전용 키로 `localStorage`에 둡니다. */
export function createStoragePersistence(storage: Storage = window.localStorage): Persistence {
  const key = "cn.mock.refreshRecords";
  return {
    read: () => {
      try {
        return storage.getItem(key);
      } catch {
        return null;
      }
    },
    write: (v) => {
      try {
        storage.setItem(key, v);
      } catch {
        /* 저장하지 못하면 새로 고침 때 로그인이 풀립니다. */
      }
    },
  };
}

/** HttpOnly 쿠키 흉내. 앱 코드에서는 읽지 않고 mock 서버만 읽습니다. */
export interface CookieJar {
  get(): string | null;
  set(value: string | null): void;
}

export function createMemoryCookieJar(): CookieJar {
  let value: string | null = null;
  return { get: () => value, set: (v) => (value = v) };
}

/** 새로 고침해도 로그인 상태가 유지되도록 `localStorage`에 둔 쿠키 흉내(mock 전용 키). */
export function createStorageCookieJar(storage: Storage = window.localStorage): CookieJar {
  const key = "cn.mock.refreshCookie";
  return {
    get: () => {
      try {
        return storage.getItem(key);
      } catch {
        return null;
      }
    },
    set: (v) => {
      try {
        if (v === null) storage.removeItem(key);
        else storage.setItem(key, v);
      } catch {
        /* 저장하지 못하면 새로 고침 때 로그인이 풀립니다. */
      }
    },
  };
}

/**
 * mock 전용 토큰 유효시간(초). 서버의 `auth.access_token_ttl_min`·`auth.refresh_token_ttl_day` 값을 읽은 것이 아니라
 * 비슷한 길이로 흉내만 냅니다. 이 파일은 mock 분기 안에서만 불러와 배포 묶음에 들어가지 않습니다.
 */
export const MOCK_TOKEN_TTL = { accessTokenTtlSec: 900, refreshTokenTtlSec: 2_592_000 } as const;

/** mock 서버가 가진 사건 하나. 사건 상세(`GET /incidents/{id}`)와 `INCIDENT_UPDATED`가 이 값에서 나옵니다. */
export interface MockIncident {
  id: string;
  recipientId: string;
  type: IncidentType;
  status: IncidentStatus;
  timer: EscalationPhase | null;
  step: 1 | 2;
  dueAt: string | null;
  detectedAt: string;
  recipientName: string;
  camera: string | null;
  /** 푸시로 알린 사건이면 그 알림 ID(열람 보고의 `notificationId`) */
  notificationId: string | null;
  isTest: boolean;
  /** 카메라가 여러 대일 때. 없으면 `camera` 한 대 */
  cameras: Array<{ label: string; isTracking: boolean }> | null;
  score: number | null;
  guardian: { isAlertEnabled: boolean; readAt: string | null };
  /** `by`가 `SELF`이면 지금 로그인한 계정이 조치한 것입니다. */
  action: { actionType: ActionType; by: "SELF" | "OTHER"; actedAt: string } | null;
  close: { closeMethod: CloseMethod; linkedIncidentId: string | null } | null;
  emergencyCall: { isAccepted: boolean } | null;
  lateBySec: number | null;
  resumedAt: string | null;
  /** 거짓이면 1·2차가 아닌 배정 담당자입니다(조회만). */
  canAct: boolean;
  assignees: Array<{ order: 1 | 2; name: string }>;
  addressError: boolean;
  /** 대응 중(현장 대응·119 신고로 끝난 뒤) 주소를 볼 수 있는 마지막 시각(밀리초). 1·2차 담당자 가운데 조치한 본인에게는 연장한 시각까지 */
  contactViewUntilMs: number | null;
  /** 연장하지 않았을 때의 마지막 시각. 조치한 본인이 아닌 담당자는 여기서 닫힙니다. */
  contactViewBaseUntilMs: number | null;
  extendCount: number;
}

export interface MockIncidentInit {
  type?: IncidentType;
  status?: IncidentStatus;
  timer?: EscalationPhase | null;
  /** 지금부터 다음 동작 마감까지(초). `null`이면 마감 없음 */
  dueInSec?: number | null;
  recipientName?: string;
  camera?: string | null;
  /** 참이면 서버가 WebSocket으로 알리지 않고 사건만 만듭니다(푸시로만 받는 경우 흉내) */
  silent?: boolean;
  /** 참이면 `INCIDENT_UPDATED` 대신 푸시(FCM 데이터 메시지)로 알립니다. 알림 ID가 생겨 사건 화면이 열람(`READ`)을 보고할 수 있습니다. */
  push?: boolean;
  isTest?: boolean;
  cameras?: Array<{ label: string; isTracking?: boolean }>;
  score?: number | null;
  guardian?: { isAlertEnabled: boolean; readAt?: string | null };
  /** 조치. `actedAgoSec`는 지금부터 몇 초 전에 조치했는지(기본 60) */
  action?: { actionType: ActionType; by: "SELF" | "OTHER"; actedAgoSec?: number } | null;
  close?: { closeMethod: CloseMethod; linkedIncidentId?: string | null } | null;
  emergencyCall?: { isAccepted: boolean } | null;
  lateBySec?: number | null;
  /** 참이면 복구 뒤 이어 간 사건 */
  resumed?: boolean;
  canAct?: boolean;
  assignees?: Array<{ order: 1 | 2; name: string }>;
  addressError?: boolean;
  /** 지금부터 대응 중 열람이 끝나기까지(초). 사건이 끝난 뒤에만 뜻이 있습니다. */
  contactViewInSec?: number | null;
}

export interface MockIncidents {
  /** 새 사건을 만들고 `INCIDENT_UPDATED`(`isNew`: true)를 내보냅니다. */
  create(init?: MockIncidentInit): MockIncident;
  /** 사건을 바꾸고 `INCIDENT_UPDATED`(`isNew`: false)를 내보냅니다. */
  update(id: string, patch: Partial<Omit<MockIncident, "id" | "recipientId">>, options?: { silent?: boolean }): void;
  /** 사건을 조치로 끝냅니다. 119 전환(`ESCALATED_119`)은 끝난 것이 아니므로 `update`로 바꿉니다. */
  close(id: string, status: Extract<IncidentStatus, "RESOLVED" | "DISMISSED">): void;
  /** 사건 상세 조회를 서버 오류로 만듭니다(상세를 못 받아도 창이 뜨는지 확인). */
  failDetail(on: boolean): void;
  /** 사건 상세 응답을 붙들어 두고(내용은 요청 시점 그대로), `releaseDetail`로 한꺼번에 돌려줍니다(늦게 도착하는 응답 흉내). */
  holdDetail(): void;
  releaseDetail(): void;
}

export interface MockServer {
  fetch: typeof fetch;
  /** 서버가 받은 요청 기록(메서드와 `/api/v1` 뒤 경로). 열람 보고 같은 호출이 없는지 확인할 때 씁니다. */
  requests: Array<{ method: string; path: string }>;
  incidents: MockIncidents;
  /** 사용자 WebSocket 흉내. 구독자가 있는 동안 "연결된" 것으로 칩니다. */
  realtime: RealtimeSource;
  realtimeSubscribers(): number;
  /** 열람·도착 보고(`POST /notifications/{id}/events`)로 서버가 받은 것 */
  notificationEvents: Array<{ notificationId: string; status: string }>;
  /** 다음 `count`번의 열람·도착 보고를 서버 오류(500)로 돌려줍니다(다시 보내는지 확인). */
  failNextNotificationEvents(count: number): void;
  /** 앱이 켜져 있을 때 받는 푸시(FCM 데이터 메시지) 흉내 */
  push: PushSource;
  emitPush(data: FcmNotificationData): void;
  /** 발급된 접근 토큰을 모두 만료시킵니다(갱신 흐름 확인용). */
  expireAccessTokens(): void;
  /** 갱신 토큰을 폐기합니다(로그인이 풀리는 흐름 확인용). */
  revokeRefreshTokens(): void;
}

interface RefreshRecord {
  accountIndex: number;
  expiresAt: number;
}

function loadRecords(persistence?: Persistence): Array<[string, RefreshRecord]> {
  try {
    const raw = persistence?.read();
    return raw ? (JSON.parse(raw) as Array<[string, RefreshRecord]>) : [];
  } catch {
    return [];
  }
}

/** 조치로 끝나지 않은 사건 상태(긴급 창의 `isActiveStatus`와 같은 뜻) */
const OPEN_STATUSES: ReadonlySet<IncidentStatus> = new Set<IncidentStatus>(["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"]);

export function createMockServer(options: MockServerOptions): MockServer {
  const cookieJar = options.cookieJar ?? createMemoryCookieJar();
  const now = options.now ?? (() => new Date());
  let seq = 0;
  /** 접근 토큰 → 계정 번호와 만료 시각 */
  const accessTokens = new Map<string, { accountIndex: number; expiresAt: number }>();
  /** 갱신 토큰 → 계정 번호와 만료 시각 */
  const refreshTokens = new Map<string, RefreshRecord>(loadRecords(options.persistence));
  const persist = () => options.persistence?.write(JSON.stringify([...refreshTokens]));

  const requests: MockServer["requests"] = [];
  const incidentMap = new Map<string, MockIncident>();
  /** 알림 ID → 사건 ID (열람 보고가 어느 사건의 것인지) */
  const notificationIncident = new Map<string, string>();
  const notificationEvents: MockServer["notificationEvents"] = [];
  let notificationEventFailures = 0;
  const realtimeListeners = new Set<(update: IncidentUpdate) => void>();
  const pushListeners = new Set<(data: FcmNotificationData) => void>();
  let incidentSeq = 0;
  let detailFails = false;
  let held: Array<() => void> | null = null;

  const traceId = () => `mock-trace-${++seq}`;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const ok = (data: unknown, status = 200) => json(status, { data, meta: { traceId: traceId() } });
  const fail = (code: ErrorCode, details: unknown = null) =>
    json(ERRORS[code].httpStatus, { error: { code, message: ERRORS[code].message, details, traceId: traceId() } });

  function issueAccessToken(accountIndex: number) {
    const expiresAt = now().getTime() + options.accessTokenTtlSec * 1000;
    const token = `mock-access-${++seq}`;
    accessTokens.set(token, { accountIndex, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** 갱신 토큰은 쓸 때마다 유효기간만 다시 잡고 값은 바꾸지 않습니다(F-AUTH-04). */
  function slideRefresh(token: string, record: RefreshRecord) {
    record.expiresAt = now().getTime() + options.refreshTokenTtlSec * 1000;
    queueMicrotask(persist);
    return new Date(record.expiresAt).toISOString();
  }

  function authenticate(req: Request): { account: MockAccount } | Response {
    const token = req.headers.get("Authorization")?.replace(/^Bearer /, "");
    const record = token ? accessTokens.get(token) : undefined;
    if (!record) return fail("AUTH_TOKEN_INVALID");
    if (record.expiresAt <= now().getTime()) return fail("AUTH_TOKEN_EXPIRED");
    return { account: MOCK_ACCOUNTS[record.accountIndex]! };
  }

  async function login(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as Partial<LoginRequest> | null;
    if (!body?.loginId || !body.password) {
      return fail("VALIDATION_FAILED", {
        fields: [
          ...(body?.loginId ? [] : [{ field: "loginId", reason: "REQUIRED" }]),
          ...(body?.password ? [] : [{ field: "password", reason: "REQUIRED" }]),
        ],
      });
    }
    const accountIndex = MOCK_ACCOUNTS.findIndex((a) => a.loginId === body.loginId);
    const account = MOCK_ACCOUNTS[accountIndex];
    // ID가 틀린 것과 비밀번호가 틀린 것을 구분하지 않습니다.
    if (!account) return fail("AUTH_INVALID_CREDENTIALS");
    if (account.reject === "LOCKED") return fail("AUTH_LOGIN_LOCKED", { retryAfterSec: MOCK_LOCK_RETRY_AFTER_SEC });
    if (account.reject === "ADMIN") return fail("AUTH_ROLE_FORBIDDEN");
    if (account.reject === "SUSPENDED") return fail("AUTH_ACCOUNT_NOT_ACTIVE");

    const refreshToken = `mock-refresh-${++seq}`;
    const record: RefreshRecord = { accountIndex, expiresAt: 0 };
    refreshTokens.set(refreshToken, record);
    persist();
    const refreshTokenExpiresAt = slideRefresh(refreshToken, record);
    const access = issueAccessToken(accountIndex);
    const delivery = body.tokenDelivery === "BODY" ? "BODY" : "COOKIE";
    if (delivery === "COOKIE") cookieJar.set(refreshToken);
    return ok({
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: delivery === "BODY" ? refreshToken : null,
      refreshTokenExpiresAt,
      accountStatus: account.me.status,
      mustChangePassword: account.mustChangePassword ?? false,
    });
  }

  async function refresh(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as { refreshToken?: string } | null;
    const token = body?.refreshToken ?? cookieJar.get() ?? undefined;
    // 쿠키로 부르는 요청은 위조 대책 헤더를 검사합니다(F-AUTH-04).
    if (!body?.refreshToken && req.headers.get("X-Requested-With") !== "carenote-web") return fail("AUTH_TOKEN_INVALID");
    const record = token ? refreshTokens.get(token) : undefined;
    if (!token || !record || record.expiresAt <= now().getTime()) return fail("AUTH_TOKEN_INVALID");
    const refreshTokenExpiresAt = slideRefresh(token, record);
    const access = issueAccessToken(record.accountIndex);
    return ok({ accessToken: access.token, accessTokenExpiresAt: access.expiresAt, refreshTokenExpiresAt });
  }

  async function logout(req: Request): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const token = cookieJar.get();
    if (token) refreshTokens.delete(token);
    cookieJar.set(null);
    const body = (await req.json().catch(() => null)) as { refreshToken?: string } | null;
    if (body?.refreshToken) refreshTokens.delete(body.refreshToken);
    persist();
    return ok(null);
  }

  function emitPushData(data: FcmNotificationData) {
    for (const listener of [...pushListeners]) listener(data);
  }

  function emitUpdate(incident: MockIncident, isNew: boolean) {
    const update: IncidentUpdate = {
      incidentId: incident.id,
      status: incident.status,
      step: incident.step,
      isNew,
      updatedAt: now().toISOString(),
    };
    for (const listener of [...realtimeListeners]) listener(update);
  }

  const incidents: MockIncidents = {
    create(init = {}) {
      const n = ++incidentSeq;
      const type = init.type ?? "FALL";
      // 도움 요청은 만들 때부터 119(모의)로 넘어간 상태이고 다음 동작은 취소 유예입니다(명세 01장 4-1).
      const status = init.status ?? (type === "HELP_REQUEST" ? "ESCALATED_119" : "NOTIFYING_1ST");
      const dueInSec = init.dueInSec === undefined ? 60 : init.dueInSec;
      const incident: MockIncident = {
        id: `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        recipientId: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        type,
        status,
        timer:
          init.timer === undefined
            ? status === "RECOVERY_PENDING"
              ? "CLOSE_CHECK"
              : type === "HELP_REQUEST"
                ? "HELP_GRACE"
                : "READ"
            : init.timer,
        step: status === "NOTIFYING_2ND" ? 2 : 1,
        dueAt: dueInSec === null ? null : new Date(now().getTime() + dueInSec * 1000).toISOString(),
        detectedAt: now().toISOString(),
        recipientName: init.recipientName ?? "홍○○",
        camera: init.camera === undefined ? "거실" : init.camera,
        notificationId: init.push ? `30000000-0000-4000-8000-${String(n).padStart(12, "0")}` : null,
        isTest: init.isTest ?? false,
        cameras: init.cameras ? init.cameras.map((c) => ({ label: c.label, isTracking: c.isTracking === true })) : null,
        score: init.score === undefined ? 82 : init.score,
        guardian: { isAlertEnabled: init.guardian?.isAlertEnabled ?? false, readAt: init.guardian?.readAt ?? null },
        action: init.action
          ? { actionType: init.action.actionType, by: init.action.by, actedAt: new Date(now().getTime() - (init.action.actedAgoSec ?? 60) * 1000).toISOString() }
          : null,
        close: init.close ? { closeMethod: init.close.closeMethod, linkedIncidentId: init.close.linkedIncidentId ?? null } : null,
        emergencyCall: init.emergencyCall ?? null,
        lateBySec: init.lateBySec ?? null,
        resumedAt: init.resumed ? now().toISOString() : null,
        canAct: init.canAct ?? true,
        assignees: init.assignees ?? [
          { order: 1, name: "김○○" },
          { order: 2, name: "이○○" },
        ],
        addressError: init.addressError ?? false,
        contactViewUntilMs: init.contactViewInSec == null ? null : now().getTime() + init.contactViewInSec * 1000,
        contactViewBaseUntilMs: init.contactViewInSec == null ? null : now().getTime() + init.contactViewInSec * 1000,
        extendCount: 0,
      };
      incidentMap.set(incident.id, incident);
      if (init.push) {
        // 푸시(FCM 데이터 메시지)로 알립니다. 사건 ID와 알림 ID만 싣고 이름·주소는 싣지 않습니다(명세 06장 6).
        notificationIncident.set(incident.notificationId!, incident.id);
        if (!init.silent) {
          emitPushData({ notificationId: incident.notificationId!, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: incident.id });
        }
      } else if (!init.silent) emitUpdate(incident, true);
      return incident;
    },
    update(id, patch, options = {}) {
      const incident = incidentMap.get(id);
      if (!incident) return;
      Object.assign(incident, patch);
      if (patch.status === "NOTIFYING_2ND") incident.step = 2;
      if (!options.silent) emitUpdate(incident, false);
    },
    close(id, status) {
      this.update(id, { status, timer: null });
    },
    failDetail(on) {
      detailFails = on;
    },
    holdDetail() {
      held = [];
    },
    releaseDetail() {
      const waiting = held ?? [];
      held = null;
      for (const release of waiting) release();
    },
  };

  /**
   * 사건 상세 응답. 보호자에게는 이름만 있는 요약(카메라·마감 시각 없음)을 줍니다(명세 06장 3-4).
   * 담당자에게는 서버가 하는 판단을 흉내 냅니다: 진행 중이면 대응 화면, 현장 대응·119 신고로 끝난 사건은 1·2차 담당자에게 열람 시간 동안만
   * 대응 화면(주소·전화번호 포함)이고, 그 밖에는 사건 기록(주소·전화번호를 응답에 넣지 않음)입니다.
   * 열람 시간 10분·연장 30분·최대 2번은 서버의 `incident.contact_view_*` 값을 흉내 낸 mock 전용 값입니다.
   */
  function incidentDetail(req: Request, id: string): Response | Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    if (detailFails) return fail("INTERNAL_ERROR");
    const viewer = auth.account.me;
    const guardian = viewer.role === "GUARDIAN";
    const camerasList = incident.cameras
      ? incident.cameras.map((c, i) => ({ deviceId: `40000000-0000-4000-8000-00000000000${i + 1}`, label: c.label, location: "LIVING_ROOM", isTracking: c.isTracking }))
      : incident.camera
        ? [{ deviceId: "40000000-0000-4000-8000-000000000001", label: incident.camera, location: "LIVING_ROOM", isTracking: true }]
        : [];
    let body: IncidentSummary | IncidentDetail;
    if (guardian) {
      body = {
        id: incident.id,
        type: incident.type,
        status: incident.status,
        isTest: incident.isTest,
        detectedAt: incident.detectedAt,
        recipient: { id: incident.recipientId, name: incident.recipientName },
      };
    } else {
      const nowMs = now().getTime();
      const open = OPEN_STATUSES.has(incident.status);
      const isActor = incident.action?.by === "SELF";
      const until = isActor ? incident.contactViewUntilMs : incident.contactViewBaseUntilMs;
      const respondingAfterClose = !open && incident.canAct && until !== null && until > nowMs;
      const view = open || respondingAfterClose ? "RESPONSE" : "RECORD";
      const contactViewUntil = respondingAfterClose ? new Date(until!).toISOString() : null;
      const canExtend = respondingAfterClose && isActor && incident.extendCount < 2 && until! - nowMs <= 10 * 60_000;
      const otherName = viewer.name === "이○○" ? "김○○" : "이○○";
      body = {
        id: incident.id,
        displayNo: `FALL-20261208-${incident.id.slice(-4)}`,
        type: incident.type,
        status: incident.status,
        escalationMode: "CHAIN",
        isTest: incident.isTest,
        detectedAt: incident.detectedAt,
        recipient: {
          id: incident.recipientId,
          name: incident.recipientName,
          age: 84,
          gender: "F",
          addressRegion: "가상동",
          ...(view === "RESPONSE"
            ? incident.addressError
              ? { addressDetail: null, addressError: true, phone: "010-0000-0000" }
              : { addressDetail: "가상로 1, 101호", phone: "010-0000-0000" }
            : {}),
        },
        cameras: camerasList,
        detection: {
          score: incident.type === "HELP_REQUEST" ? null : incident.score,
          verification: "OK",
          features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78 },
        },
        chain: {
          step: incident.step,
          timer: incident.timer,
          dueAt: incident.dueAt,
          recheckResult: null,
          observation: { isRealtimeOk: true, postureSummary: null },
        },
        guardian: incident.guardian,
        live: null,
        action: incident.action
          ? {
              id: "50000000-0000-4000-8000-000000000001",
              actionType: incident.action.actionType,
              actedBy: isActor ? viewer.id : "00000000-0000-4000-8000-999999999999",
              actedByName: isActor ? viewer.name : otherName,
              actedAt: incident.action.actedAt,
            }
          : null,
        outcome: null,
        close: incident.close,
        emergencyCall: incident.emergencyCall ? { isAccepted: incident.emergencyCall.isAccepted, acceptedAt: incident.emergencyCall.isAccepted ? incident.detectedAt : null } : null,
        lateBySec: incident.lateBySec,
        resumedAt: incident.resumedAt,
        assignees: incident.assignees,
        report: null,
        myPermissions: {
          canAct: incident.canAct && (open || respondingAfterClose),
          canExtendLive: false,
          view,
          contactViewUntil,
          canExtendContactView: canExtend,
        },
      };
    }
    const response = ok(body);
    // 붙들어 둔 동안에는 요청 시점의 내용 그대로 늦게 돌려줍니다.
    if (held) return new Promise<Response>((resolve) => held!.push(() => resolve(response)));
    return response;
  }

  /** `POST /incidents/{id}/contact-view-extensions`: 조치한 본인만, 끝나기 10분 전부터, 최대 2번(명세 03 F-INC-02). */
  function extendContactView(req: Request, id: string): Response {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    const incident = incidentMap.get(id);
    if (!incident) return fail("RESOURCE_NOT_FOUND");
    const nowMs = now().getTime();
    const until = incident.contactViewUntilMs;
    const allowed =
      !OPEN_STATUSES.has(incident.status) &&
      incident.action?.by === "SELF" &&
      until !== null &&
      until > nowMs &&
      until - nowMs <= 10 * 60_000 &&
      incident.extendCount < 2;
    if (!allowed) return fail("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
    incident.contactViewUntilMs = until + 30 * 60_000;
    incident.extendCount += 1;
    emitUpdate(incident, false);
    return ok({ contactViewUntil: new Date(incident.contactViewUntilMs).toISOString() });
  }

  /** `POST /notifications/{id}/events`: 로그인 토큰으로 오는 열람·도착 보고(명세 06장 3-3). */
  async function notificationEvent(req: Request, notificationId: string): Promise<Response> {
    const auth = authenticate(req);
    if (auth instanceof Response) return auth;
    if (notificationEventFailures > 0) {
      notificationEventFailures -= 1;
      return fail("INTERNAL_ERROR");
    }
    const body = (await req.json().catch(() => null)) as { status?: string } | null;
    if (body?.status !== "READ" && body?.status !== "DELIVERED") {
      return fail("VALIDATION_FAILED", { fields: [{ field: "status", reason: "INVALID" }] });
    }
    notificationEvents.push({ notificationId, status: body.status });
    const incident = incidentMap.get(notificationIncident.get(notificationId) ?? "");
    return ok({
      notificationId,
      status: body.status,
      incident: { id: incident?.id ?? "", isActive: incident ? OPEN_STATUSES.has(incident.status) : true },
    });
  }

  const handlers: Record<string, (req: Request, url: URL) => Response | Promise<Response>> = {
    "POST /auth/sessions": (req) => login(req),
    "POST /auth/tokens": (req) => refresh(req),
    "DELETE /auth/sessions/current": (req) => logout(req),
    "GET /users/me": (req) => {
      const auth = authenticate(req);
      return auth instanceof Response ? auth : ok(auth.account.me satisfies Me);
    },
    "GET /users/me/summary": (req) => {
      const auth = authenticate(req);
      return auth instanceof Response ? auth : ok(MOCK_HOME_SUMMARY);
    },
    "GET /recipients": (req, url) => {
      const auth = authenticate(req);
      if (auth instanceof Response) return auth;
      if (auth.account.me.role === "GUARDIAN" || url.searchParams.get("view") !== "dashboard") return fail("AUTH_ROLE_FORBIDDEN");
      return ok(mockDashboard(now()));
    },
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const req = new Request(input instanceof Request ? input : new URL(String(input), "http://mock.local"), init);
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*\/api\/v1/, "");
    requests.push({ method: req.method, path: `${path}${url.search}` });
    const incident = /^\/incidents\/([^/]+)$/.exec(path);
    if (req.method === "GET" && incident) return incidentDetail(req, decodeURIComponent(incident[1]!));
    const extension = /^\/incidents\/([^/]+)\/contact-view-extensions$/.exec(path);
    if (req.method === "POST" && extension) return extendContactView(req, decodeURIComponent(extension[1]!));
    const event = /^\/notifications\/([^/]+)\/events$/.exec(path);
    if (req.method === "POST" && event) return notificationEvent(req, decodeURIComponent(event[1]!));
    const handler = handlers[`${req.method} ${path}`];
    return handler ? handler(req, url) : fail("RESOURCE_NOT_FOUND");
  };

  return {
    fetch: mockFetch,
    requests,
    incidents,
    realtime: {
      subscribe(listener) {
        realtimeListeners.add(listener);
        return () => realtimeListeners.delete(listener);
      },
    },
    realtimeSubscribers: () => realtimeListeners.size,
    push: {
      subscribe(listener) {
        pushListeners.add(listener);
        return () => pushListeners.delete(listener);
      },
    },
    emitPush(data) {
      emitPushData(data);
    },
    notificationEvents,
    failNextNotificationEvents(count) {
      notificationEventFailures = count;
    },
    expireAccessTokens() {
      for (const record of accessTokens.values()) record.expiresAt = 0;
    },
    revokeRefreshTokens() {
      refreshTokens.clear();
      persist();
    },
  };
}
