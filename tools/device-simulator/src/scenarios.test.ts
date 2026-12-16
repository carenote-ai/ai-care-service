import { randomUUID } from "node:crypto";
import { DeviceEvent, WsMessage } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { createApiClient, type FetchLike } from "./api.js";
import { SIMULATOR_APP_VERSION } from "./defaults.js";
import { AuthRejectedError, openDeviceLink, realtimeUrl, type DeviceLink, type SocketLike } from "./realtime.js";
import { runFallScenario, runHeartbeats, runHeartbeatsForDevices, runLongLying, ScenarioError, SCENARIOS, type Clock } from "./scenarios.js";

// 가짜 HTTP 서버와 가짜 WebSocket 서버로 각본을 돌립니다. 가짜 서버는 서버의 재확인 좌표 검사(명세 03 F-DET-07)를 흉내 냅니다:
// 요청 번호가 지금 번호와 같고, 순번이 카메라별 요청 번호마다 늘어나고, 메시지 시각이 서버 시각과 10초 안이어야 합니다.

const TOKEN = "test-device-token-value";
const DEVICE_ID = "50000000-0000-4000-8000-000000000003";
const INCIDENT_ID = "70000000-0000-4000-8000-0000000000aa";
const API_URL = "http://localhost:3000";

/** 시간을 건너뛰는 시계. `sleep`이 시계를 앞으로 보내고 다른 작업(가짜 서버의 메시지)이 돌 틈을 줍니다. */
function fakeClock(): Clock & { elapsedMs(): number } {
  let elapsed = 0;
  const base = Date.parse("2026-12-11T10:00:00+09:00");
  return {
    now: () => new Date(base + elapsed),
    sleep: async (ms) => {
      elapsed += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
    elapsedMs: () => elapsed,
  };
}

interface Frame {
  ts: string;
  payload: { incidentId: string; deviceId: string; posture: string; lm: unknown[] | null; recheckRequestId: string | null; seq: number };
}

interface FallBehavior {
  status: number;
  body: unknown;
}

class FakeServer {
  readonly requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  /** `GET /devices/{deviceId}/state` 요청 */
  readonly stateRequests: Array<{ url: string; headers: Record<string, string>; atMs: number; signal: AbortSignal | undefined }> = [];
  /** 남은 횟수만큼 상태 조회가 네트워크 예외를 던집니다(`fetch failed`) */
  stateThrowCount = 0;
  /** 참이면 상태 조회에 답하지 않습니다. 요청의 시간 제한 신호가 끊을 때까지 기다립니다 */
  isStateHanging = false;
  /** `GET /devices/{deviceId}/state`의 답. 기본은 이벤트 응답의 사건으로 사건 모드 유지 */
  state: FallBehavior = { status: 200, body: { data: { incidentMode: true, incidentId: INCIDENT_ID, recoveryPending: false, recheckRequestId: null }, meta: {} } };
  readonly sent: Array<{ type: string; payload: unknown }> = [];
  readonly frames: Frame[] = [];
  readonly violations: string[] = [];
  /** 서버가 지금 정해 둔 재확인 요청 번호 */
  currentRecheckId: string | null = null;
  private readonly lastSeq = new Map<string, number>();
  private socket: FakeSocket | null = null;
  isTokenAccepted = true;
  heartbeat: FallBehavior = { status: 503, body: { error: { code: "SERVICE_NOT_READY" } } };
  fall: FallBehavior = { status: 201, body: { data: { incidentId: INCIDENT_ID, merged: false, incidentMode: true }, meta: {} } };
  /** 좌표 하나를 받을 때마다 부릅니다. 가짜 서버가 응답하는 방식을 시험마다 정합니다. */
  onFrame: (frame: Frame, index: number, server: FakeServer) => void = () => undefined;

  constructor(private readonly clock: Clock) {}

  readonly fetch: FetchLike = async (input, init) => {
    if (init.method === "GET") {
      expect(input).toBe(`${API_URL}/api/v1/devices/${DEVICE_ID}/state`);
      this.stateRequests.push({ url: input, headers: init.headers, atMs: this.clock.now().getTime(), signal: init.signal });
      if (this.isStateHanging) {
        const signal = init.signal;
        return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error)));
      }
      if (this.stateThrowCount > 0) {
        this.stateThrowCount -= 1;
        throw new TypeError("fetch failed");
      }
      return { status: this.state.status, text: async () => JSON.stringify(this.state.body) };
    }
    const body: unknown = JSON.parse(init.body ?? "");
    this.requests.push({ url: input, headers: init.headers, body });
    const parsed = DeviceEvent.safeParse(body);
    if (!parsed.success) {
      return { status: 400, text: async () => JSON.stringify({ error: { code: "VALIDATION_FAILED" } }) };
    }
    const behavior = parsed.data.type === "FALL_DETECTED" ? this.fall : this.heartbeat;
    return { status: behavior.status, text: async () => JSON.stringify(behavior.body) };
  };

  readonly factory = (url: string): SocketLike => {
    expect(url).toBe("ws://localhost:3000/api/v1/realtime");
    this.socket = new FakeSocket(this);
    return this.socket;
  };

  /** 서버 → 기기 메시지 */
  push(type: string, payload: Record<string, unknown>): void {
    this.socket?.deliver({ type, ts: this.clock.now().toISOString(), traceId: randomUUID(), payload });
  }

  closeFromServer(): void {
    this.socket?.closeFromServer();
  }

  receive(raw: string): void {
    const message = WsMessage.parse(JSON.parse(raw));
    this.sent.push({ type: message.type, payload: message.payload });
    if (message.type === "AUTH") {
      const isOk = this.isTokenAccepted && message.payload.token === TOKEN;
      this.push("AUTH_RESULT", { isOk, reason: isOk ? null : "AUTH_TOKEN_INVALID" });
      return;
    }
    if (message.type !== "SKELETON_FRAME") {
      return;
    }
    const frame = { ts: message.ts, payload: message.payload } as unknown as Frame;
    this.check(frame);
    this.frames.push(frame);
    this.onFrame(frame, this.frames.length, this);
  }

  /** 서버의 재확인 좌표 검사를 흉내 냅니다 */
  private check(frame: Frame): void {
    const { recheckRequestId, seq, deviceId } = frame.payload;
    if (deviceId !== DEVICE_ID) {
      this.violations.push("DEVICE_MISMATCH");
    }
    if (this.currentRecheckId === null) {
      return;
    }
    if (recheckRequestId !== this.currentRecheckId) {
      this.violations.push(`REQUEST_ID_MISMATCH:${String(recheckRequestId)}`);
      return;
    }
    if (Math.abs(this.clock.now().getTime() - Date.parse(frame.ts)) > 10_000) {
      this.violations.push("STALE_FRAME");
    }
    const key = `${recheckRequestId}:${deviceId}`;
    if (seq <= (this.lastSeq.get(key) ?? 0)) {
      this.violations.push(`SEQ_NOT_INCREASING:${seq}`);
    }
    this.lastSeq.set(key, seq);
  }

  recheck(): string {
    const id = randomUUID();
    this.currentRecheckId = id;
    this.push("RECHECK_REQUEST", { incidentId: INCIDENT_ID, recheckRequestId: id });
    return id;
  }
}

class FakeSocket implements SocketLike {
  private readonly listeners: Record<string, Array<(event: never) => void>> = {};
  private isClosed = false;

  constructor(private readonly server: FakeServer) {
    setImmediate(() => this.emit("open", undefined as never));
  }

  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: never) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: string): void {
    this.server.receive(data);
  }

  close(): void {
    this.closeFromServer();
  }

  closeFromServer(): void {
    if (!this.isClosed) {
      this.isClosed = true;
      setImmediate(() => this.emit("close", {} as never));
    }
  }

  deliver(message: unknown): void {
    setImmediate(() => !this.isClosed && this.emit("message", { data: JSON.stringify(message) } as never));
  }

  private emit(type: string, event: never): void {
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }
}

function setup() {
  const clock = fakeClock();
  const server = new FakeServer(clock);
  const logs: string[] = [];
  const api = createApiClient({ baseUrl: API_URL, deviceId: DEVICE_ID, token: TOKEN, fetch: server.fetch });
  const connect = (): Promise<DeviceLink> => openDeviceLink({ url: realtimeUrl(API_URL), token: TOKEN, factory: server.factory, now: () => clock.now() });
  return { clock, server, logs, api, connect, log: (line: string) => logs.push(line) };
}

describe("낙상 각본", () => {
  it("낙상 감지 이벤트: 기기 토큰으로 계약 형식을 보내고, 첫 실시간 메시지는 AUTH다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => index === 2 && s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
    const link = await connect();
    await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });

    expect(server.sent[0]?.type).toBe("AUTH");
    const fall = server.requests.find((r) => (r.body as { type?: string }).type === "FALL_DETECTED");
    expect(fall?.url).toBe(`${API_URL}/api/v1/devices/${DEVICE_ID}/events`);
    expect(fall?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(fall?.headers["X-App-Version"]).toBe(SIMULATOR_APP_VERSION);
    expect(DeviceEvent.safeParse(fall?.body).success).toBe(true);
    // 테스트 표시는 서버가 붙입니다. 본문에 테스트 값을 넣지 않습니다.
    expect(JSON.stringify(fall?.body)).not.toMatch(/isTest|isDemo|demo/i);
  });

  it("heartbeat 정상: 낙상보다 먼저 보내고, 서버가 아직 받지 않아도(503) 각본은 이어 간다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    server.onFrame = (_frame, index, s) => index === 1 && s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });

    expect((server.requests[0]?.body as { type: string }).type).toBe("HEARTBEAT");
    expect((server.requests[1]?.body as { type: string }).type).toBe("FALL_DETECTED");
    const heartbeat = DeviceEvent.parse(server.requests[0]?.body);
    expect(heartbeat.type === "HEARTBEAT" && heartbeat.payload.isCameraOk && !heartbeat.payload.isTooDark && heartbeat.payload.isWsConnected).toBe(true);
    expect(logs.some((line) => line.includes("heartbeat를 서버가 받지 않음") && line.includes("SERVICE_NOT_READY"))).toBe(true);
    expect(result.stopReason).toBe("INCIDENT_MODE_STOP");
  });

  it("누움 유지: 이벤트 응답의 사건 ID로 좌표를 보내고, 재확인 요청마다 그 번호와 카메라별 순번을 싣는다", async () => {
    const { clock, server, api, connect, log } = setup();
    let firstRecheckId = "";
    let secondRecheckId = "";
    server.onFrame = (_frame, index, s) => {
      if (index === 3) {
        firstRecheckId = s.recheck();
      } else if (index === 13) {
        secondRecheckId = s.recheck(); // 새 요청 번호 → 순번이 다시 1부터
      } else if (index === 23) {
        s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
      }
    };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });

    expect(result).toMatchObject({ incidentId: INCIDENT_ID, merged: false, stopReason: "INCIDENT_MODE_STOP", recheckRequestsSeen: 2 });
    const before = server.frames.filter((f) => f.payload.recheckRequestId === null);
    expect(before.length).toBeGreaterThanOrEqual(3);
    expect(before.every((f) => f.payload.incidentId === INCIDENT_ID && f.payload.deviceId === DEVICE_ID)).toBe(true);

    const first = server.frames.filter((f) => f.payload.recheckRequestId === firstRecheckId);
    const second = server.frames.filter((f) => f.payload.recheckRequestId === secondRecheckId);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(first.map((f) => f.payload.seq)).toEqual(first.map((_f, i) => i + 1));
    expect(second.map((f) => f.payload.seq)).toEqual(second.map((_f, i) => i + 1));
    expect(server.violations).toEqual([]);
    // 끝까지 누워 있음
    expect(new Set(server.frames.map((f) => f.payload.posture))).toEqual(new Set(["LYING"]));
    // 좌표 형식은 계약대로(관절 33개)
    expect(server.frames.every((f) => f.payload.lm?.length === 33)).toBe(true);
  });

  it("회복: 재확인 요청을 받은 뒤 일어나 앉고, 앉음이 회복 기준 5초 이상 이어진다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => {
      if (index === 3) {
        s.recheck();
      } else if (index === 3 + 50) {
        s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
      }
    };
    const link = await connect();
    await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.recover });

    const afterRecheck = server.frames.filter((f) => f.payload.recheckRequestId !== null);
    const upright = afterRecheck.filter((f) => f.payload.posture === "SIT_OR_STAND");
    expect(afterRecheck[0]?.payload.posture).toBe("LYING");
    expect(upright.length).toBeGreaterThan(0);
    // 앉음이 시작된 뒤 마지막 좌표까지의 시간(서버는 받은 시각으로 셈) ≥ alert.recovery_hold_sec(5초)
    const heldMs = Date.parse((afterRecheck.at(-1) as Frame).ts) - Date.parse((upright[0] as Frame).ts);
    expect(heldMs).toBeGreaterThanOrEqual(5000);
    // 앉은 뒤에는 다시 눕지 않음
    const firstUpright = afterRecheck.indexOf(upright[0] as Frame);
    expect(afterRecheck.slice(firstUpright).every((f) => f.payload.posture === "SIT_OR_STAND")).toBe(true);
    expect(server.violations).toEqual([]);
  });

  it("사건 모드가 끝나지 않으면 최대 시간에 멈춘다", async () => {
    const { clock, server, api, connect, log } = setup();
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, maxSeconds: 2 });
    expect(result.stopReason).toBe("TIME_LIMIT");
    expect(result.framesSent).toBe(10);
    expect(server.frames).toHaveLength(10);
  });

  it("사건이 끝나면(119·조치·회복) 서버 상태를 물어 스스로 멈추고, 멈춘 이유를 로그에 남긴다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    // 좌표 5개(1초) 뒤 사건이 끝남: 서버는 INCIDENT_MODE_STOP을 보내지 않고, 상태 조회만 "사건 모드 아님"으로 답함
    server.onFrame = (_frame, index, s) => {
      if (index === 5) {
        s.state = { status: 200, body: { data: { incidentMode: false, incidentId: null, recoveryPending: false, recheckRequestId: null }, meta: {} } };
      }
    };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, maxSeconds: 120 });

    expect(result.stopReason).toBe("INCIDENT_ENDED");
    // 기본 2초마다 물어 2초에 바로 멈춤(최대 시간 120초까지 가지 않음)
    expect(server.stateRequests).toHaveLength(1);
    expect(clock.elapsedMs()).toBeLessThan(3000);
    expect(result.framesSent).toBe(10);
    expect(server.stateRequests[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(logs.some((line) => line.includes(`사건 ${INCIDENT_ID}`) && line.includes("사건 모드 아님") && line.includes("INCIDENT_ENDED"))).toBe(true);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("사건 모드가 이어지는 동안은 정한 간격마다 묻고 계속 보낸다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => index === 30 && s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, stateCheckSec: 1 });
    expect(result.stopReason).toBe("INCIDENT_MODE_STOP");
    expect(result.framesSent).toBe(30);
    // 6초 동안 1초마다: 1·2·3·4·5초
    expect(server.stateRequests.map((r) => r.atMs - (server.stateRequests[0]?.atMs ?? 0))).toEqual([0, 1000, 2000, 3000, 4000]);
  });

  it("서버 상태가 다른 사건을 사건 모드로 답하면 이 사건은 끝난 것으로 보고 멈춘다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    const other = "70000000-0000-4000-8000-0000000000cc";
    server.state = { status: 200, body: { data: { incidentMode: true, incidentId: other, recoveryPending: false, recheckRequestId: null }, meta: {} } };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, maxSeconds: 60 });
    expect(result.stopReason).toBe("INCIDENT_ENDED");
    expect(logs.some((line) => line.includes(`다른 사건 ${other}`))).toBe(true);
  });

  it("서버 상태를 묻지 못하면 한 번만 경고하고 좌표를 계속 보내다 최대 시간에 멈춘다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    server.state = { status: 503, body: { error: { code: "SERVICE_NOT_READY" } } };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, maxSeconds: 10 });
    expect(result.stopReason).toBe("TIME_LIMIT");
    expect(result.framesSent).toBe(50);
    expect(server.stateRequests.length).toBeGreaterThan(1);
    expect(logs.filter((line) => line.includes("사건 모드 상태를 묻지 못함"))).toEqual(["사건 모드 상태를 묻지 못함 (HTTP 503, SERVICE_NOT_READY). 좌표를 계속 보냅니다"]);
  });

  it("상태 조회가 네트워크 예외를 던져도 죽지 않고, 다음 주기에 다시 물어 답을 받으면 멈춘다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    server.stateThrowCount = 2;
    server.state = { status: 200, body: { data: { incidentMode: false, incidentId: null, recoveryPending: false, recheckRequestId: null }, meta: {} } };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, maxSeconds: 60 });
    expect(result.stopReason).toBe("INCIDENT_ENDED");
    // 2초·4초에 실패, 6초에 성공
    expect(server.stateRequests).toHaveLength(3);
    expect(result.framesSent).toBe(30);
    expect(logs.filter((line) => line.includes("사건 모드 상태를 묻지 못함"))).toEqual(["사건 모드 상태를 묻지 못함 (연결 실패). 좌표를 계속 보냅니다"]);
    // 조회마다 시간 제한 신호를 싣습니다(서버가 답하지 않아도 좌표 루프가 오래 멈추지 않게)
    expect(server.stateRequests.every((r) => r.signal instanceof AbortSignal)).toBe(true);
  });

  it("상태 조회에 서버가 답하지 않으면 시간 제한 뒤 실패로 보고 좌표를 계속 보낸다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    server.isStateHanging = true;
    const link = await connect();
    const startedAt = Date.now();
    // 2초에 한 번 묻고(시간 제한 1.5초, 실제 시간), 4초에 최대 시간으로 멈춤
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying, fps: 5, maxSeconds: 4 });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1400);
    expect(result.stopReason).toBe("TIME_LIMIT");
    expect(server.stateRequests).toHaveLength(1);
    expect(result.framesSent).toBe(20);
    expect(logs.filter((line) => line.includes("사건 모드 상태를 묻지 못함"))).toEqual(["사건 모드 상태를 묻지 못함 (연결 실패). 좌표를 계속 보냅니다"]);
  });

  it("회복: 재확인 중에는 사건 모드가 이어져 좌표를 계속 보내고, 회복으로 사건 모드가 끝나면 멈춘다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => {
      if (index === 3) {
        s.recheck();
      } else if (index === 3 + 50) {
        // 앉음 5초 이상 → 서버가 회복 대기(RECOVERY_PENDING)로 바꿔 사건 모드가 끝남
        s.state = { status: 200, body: { data: { incidentMode: false, incidentId: null, recoveryPending: true, recheckRequestId: null }, meta: {} } };
      }
    };
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.recover, fps: 5, maxSeconds: 120 });

    expect(result.stopReason).toBe("INCIDENT_ENDED");
    // 재확인 중에도 여러 번 물었지만 멈추지 않음
    expect(server.stateRequests.length).toBeGreaterThanOrEqual(5);
    const afterRecheck = server.frames.filter((f) => f.payload.recheckRequestId !== null);
    expect(afterRecheck.length).toBeGreaterThanOrEqual(50);
    expect(afterRecheck.at(-1)?.payload.posture).toBe("SIT_OR_STAND");
    expect(server.violations).toEqual([]);
    // 사건 모드가 끝난 뒤 다음 조회(2초 안)에 멈춤
    expect(result.framesSent).toBeLessThanOrEqual(3 + 50 + 10);
  });

  it("끊김: 재확인 요청이 오면 연결을 끊어 좌표를 더 보내지 않고, 사건이 끝날 때까지 상태를 묻는다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => {
      if (index === 3) {
        s.recheck();
      }
    };
    // 8초가 지나면 서버가 사건 모드를 끝냅니다(119).
    const getDeviceState = async () => {
      if (clock.elapsedMs() >= 8000) {
        server.state = { status: 200, body: { data: { incidentMode: false, incidentId: null, recoveryPending: false, recheckRequestId: null }, meta: {} } };
      }
      return api.getDeviceState();
    };
    const link = await connect();
    const result = await runFallScenario({ api: { ...api, getDeviceState }, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.cut, fps: 5, maxSeconds: 60 });

    expect(result.stopReason).toBe("INCIDENT_ENDED");
    expect(result.framesSent).toBe(3);
    expect(result.recheckRequestsSeen).toBe(1);
    expect(server.frames).toHaveLength(3);
  });

  it("실시간 연결이 끊기면 멈춘다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.onFrame = (_frame, index, s) => index === 2 && s.closeFromServer();
    const link = await connect();
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });
    expect(result.stopReason).toBe("DISCONNECTED");
  });

  it("서버가 INCIDENT_MODE_START를 보내면 그 사건으로 좌표를 보낸다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.fall = { status: 201, body: { data: { incidentId: INCIDENT_ID, merged: true, incidentMode: false }, meta: {} } };
    const other = "70000000-0000-4000-8000-0000000000bb";
    server.onFrame = (frame, index, s) => {
      if (index === 1) {
        expect(frame.payload.incidentId).toBe(other);
        s.push("INCIDENT_MODE_STOP", { incidentId: other });
      }
    };
    const link = await connect();
    server.push("INCIDENT_MODE_START", { incidentId: other }); // 인증 직후 서버가 보내는 현재 상태
    const result = await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });
    expect(result.stopReason).toBe("INCIDENT_MODE_STOP");
  });

  it("--no-realtime: 이벤트만 보내고 좌표는 보내지 않는다", async () => {
    const { clock, server, api, log } = setup();
    const result = await runFallScenario({ api, link: null, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });
    expect(result).toMatchObject({ incidentId: INCIDENT_ID, framesSent: 0, stopReason: "EVENT_ONLY" });
    expect(server.requests).toHaveLength(2);
  });

  it("서버가 낙상 이벤트를 거부하면 오류 코드와 함께 실패하고 연결을 닫는다", async () => {
    const { clock, server, api, connect, log } = setup();
    server.fall = { status: 401, body: { error: { code: "AUTH_TOKEN_INVALID", message: "기기 토큰이 올바르지 않습니다." } } };
    const link = await connect();
    const failure = runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });
    await expect(failure).rejects.toBeInstanceOf(ScenarioError);
    await expect(failure).rejects.toThrow(/HTTP 401, AUTH_TOKEN_INVALID/);
    await link.closed;
    expect(server.frames).toHaveLength(0);
  });

  it("기기 토큰이 거부되면 실시간 연결 인증 실패로 알린다", async () => {
    const { server, connect } = setup();
    server.isTokenAccepted = false;
    const failure = connect();
    await expect(failure).rejects.toBeInstanceOf(AuthRejectedError);
    await expect(failure).rejects.toThrow(/AUTH_TOKEN_INVALID/);
  });

  it("출력과 오류 문장에 토큰 값을 남기지 않는다", async () => {
    const { clock, server, api, connect, log, logs } = setup();
    server.onFrame = (_frame, index, s) => index === 2 && s.push("INCIDENT_MODE_STOP", { incidentId: INCIDENT_ID });
    const link = await connect();
    await runFallScenario({ api, link, clock, log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying });
    expect(logs.join("\n")).not.toContain(TOKEN);

    const failing = setup();
    failing.server.fall = { status: 401, body: { error: { code: "AUTH_TOKEN_INVALID" } } };
    const failLink = await failing.connect();
    const error = await runFallScenario({ api: failing.api, link: failLink, clock: failing.clock, log: failing.log }, { deviceId: DEVICE_ID, scenario: SCENARIOS.lying }).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });
});

describe("heartbeat 명령", () => {
  it("정해진 횟수만큼 주기를 두고 보낸다", async () => {
    const { clock, server, api, log } = setup();
    server.heartbeat = { status: 201, body: { data: {}, meta: {} } };
    const result = await runHeartbeats({ api, clock, log }, { count: 3, intervalSec: 60 });
    expect(result).toEqual({ sent: 3, failed: 0 });
    expect(clock.elapsedMs()).toBe(2 * 60_000);
  });

  it("서버가 받지 않으면 실패로 센다", async () => {
    const { clock, api, log } = setup();
    const result = await runHeartbeats({ api, clock, log }, { count: 2, intervalSec: 1 });
    expect(result).toEqual({ sent: 0, failed: 2 });
  });
});

describe("장시간 누움과 heartbeat 경고 값 (#92)", () => {
  it("장시간 누움 이벤트를 contracts 형식으로 보내고, 서버가 503이면 #174를 알린다", async () => {
    const { clock, server, api, log, logs } = setup();
    const result = await runLongLying({ api, clock, log }, { rule: "DAYTIME" });
    expect(result.isOk).toBe(false);
    const sent = DeviceEvent.parse(server.requests[0]?.body);
    expect(sent).toMatchObject({ type: "LYING_DETECTED", payload: { rule: "DAYTIME", stillSec: 1800 } });
    expect(logs.join("\n")).toContain("#174");
  });

  it.each([
    ["low-battery", { batteryPct: 10, isCharging: false }],
    ["high-temp", { temperatureC: 50 }],
  ] as const)("heartbeat %s 값을 싣는다", async (status, payload) => {
    const { clock, server, api, log } = setup();
    await runHeartbeats({ api, clock, log }, { count: 1, intervalSec: 1, status });
    expect(DeviceEvent.parse(server.requests[0]?.body)).toMatchObject({ type: "HEARTBEAT", payload });
  });
});

describe("heartbeat --all-seed-devices (#297)", () => {
  const DEVICES = [
    { label: "안방", id: "50000000-0000-4000-8000-000000000001" },
    { label: "거실", id: "50000000-0000-4000-8000-000000000002" },
    { label: "시뮬레이터", id: "50000000-0000-4000-8000-000000000003" },
  ];

  function devicesFor(statusOf: (deviceId: string) => number) {
    const urls: string[] = [];
    const fetch: FetchLike = async (input) => {
      urls.push(input);
      const status = statusOf(DEVICES.find((device) => input.includes(device.id))!.id);
      return { status, text: async () => JSON.stringify(status < 300 ? { data: {}, meta: {} } : { error: { code: "SERVICE_NOT_READY" } }) };
    };
    const targets = DEVICES.map((device) => ({ label: device.label, api: createApiClient({ baseUrl: API_URL, deviceId: device.id, token: TOKEN, fetch }) }));
    return { urls, targets };
  }

  it("기기마다 자기 주소로 정해진 횟수만큼 보내고 줄 앞에 기기 이름을 붙인다", async () => {
    const { urls, targets } = devicesFor(() => 201);
    const logs: string[] = [];
    const result = await runHeartbeatsForDevices({ clock: fakeClock(), log: (line) => void logs.push(line) }, targets, { count: 2, intervalSec: 60 });
    expect(result).toEqual({ sent: 6, failed: 0 });
    for (const device of DEVICES) {
      expect(urls.filter((url) => url.includes(device.id))).toHaveLength(2);
      expect(logs.filter((line) => line.startsWith(`[${device.label}] `))).toHaveLength(2);
    }
    expect(logs.every((line) => line.startsWith("["))).toBe(true);
    expect(logs.join(" ")).not.toContain(TOKEN);
  });

  it("한 기기가 실패해도 나머지는 계속 보내고 기기별로 실패를 센다", async () => {
    const { targets } = devicesFor((deviceId) => (deviceId === DEVICES[1]!.id ? 503 : 201));
    const logs: string[] = [];
    const result = await runHeartbeatsForDevices({ clock: fakeClock(), log: (line) => void logs.push(line) }, targets, { count: 2, intervalSec: 1 });
    expect(result).toEqual({ sent: 4, failed: 2 });
    expect(logs.filter((line) => line.startsWith("[거실] ") && line.includes("받지 않음"))).toHaveLength(2);
  });

  it("멈춤 신호가 오면 더 보내지 않는다", async () => {
    const { urls, targets } = devicesFor(() => 201);
    const abort = new AbortController();
    abort.abort();
    const result = await runHeartbeatsForDevices({ clock: fakeClock(), log: () => undefined, signal: abort.signal }, targets, { count: 0, intervalSec: 60 });
    expect(result).toEqual({ sent: 0, failed: 0 });
    expect(urls).toHaveLength(0);
  });
});
