import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DeviceCalibrationRequest,
  DeviceCalibrationResponse,
  AdminDeviceListItem,
  DeviceConfigResponse,
  DeviceListItem,
  DeviceRegistrationCodeCreateRequest,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatus,
  DeviceRegistrationCodeStatusResponse,
  DeviceRegistrationQrPayload,
  DeviceRegistrationRequest,
  DeviceRegistrationResponse,
  DeviceRevocationResponse,
  DeviceShadowModelResponse,
  DeviceStateQuery,
  DeviceStateResponse,
  DeviceUpdateRequest,
} from "./index.js";

// 기기 등록 코드·목록·폐기 API 형식 (명세 F-DEV-01·05, 06장 2-3, 이슈 #94). 시험용 가상 값입니다.
const at = "2026-12-10T10:00:00+09:00";
const health = {
  connection: "OFFLINE",
  offlineReason: "NO_HEARTBEAT",
  offlineSince: null,
  lastHeartbeatAt: null,
  lastBatteryPct: null,
  lastIsCharging: null,
  lastTemperatureC: null,
  lastActualFps: null,
  lastMotionAt: null,
  appVersion: "1.0.0",
  warnings: [],
};
const device = { id: randomUUID(), recipientId: randomUUID(), location: "BEDROOM", label: "안방", status: "ACTIVE", registeredAt: at, revokedAt: null, health, isDemoModeAllowed: false };

describe("등록 코드 발급 `POST /recipients/{recipientId}/device-registration-codes`", () => {
  it("위치 라벨과 표시 이름을 받고, 표시 이름의 앞뒤 빈칸을 뗀다", () => {
    expect(DeviceRegistrationCodeCreateRequest.parse({ location: "BEDROOM", label: " 안방 " })).toEqual({ location: "BEDROOM", label: "안방" });
  });

  it("모르는 위치, 빈 표시 이름, 너무 긴 표시 이름은 받지 않는다", () => {
    expect(DeviceRegistrationCodeCreateRequest.safeParse({ location: "ROOF", label: "안방" }).success).toBe(false);
    expect(DeviceRegistrationCodeCreateRequest.safeParse({ location: "BEDROOM", label: "  " }).success).toBe(false);
    expect(DeviceRegistrationCodeCreateRequest.safeParse({ location: "BEDROOM", label: "가".repeat(31) }).success).toBe(false);
  });

  it("발급 응답은 코드 ID, 코드, 만료 시각, 서버 시각을 싣는다", () => {
    const data = { codeId: randomUUID(), code: "test-code", location: "KITCHEN", label: "주방", expiresAt: at, serverTime: at };
    expect(DeviceRegistrationCodeCreateResponse.parse(data)).toEqual(data);
  });
});

describe("QR 내용 `DeviceRegistrationQrPayload`", () => {
  it("서버 주소와 등록 코드만 받는다", () => {
    expect(DeviceRegistrationQrPayload.parse({ serverUrl: "https://api.example.test", code: "test-code" })).toEqual({
      serverUrl: "https://api.example.test",
      code: "test-code",
    });
  });

  it("https 출처만 받는다: http, 다른 스킴, 경로·쿼리·계정 정보가 붙은 주소는 거부한다", () => {
    const ok = (serverUrl: string) => DeviceRegistrationQrPayload.safeParse({ serverUrl, code: "test-code" }).success;
    expect(ok("https://api.example.test:8443")).toBe(true);
    expect(ok("http://api.example.test")).toBe(false);
    expect(ok("http://localhost:3000")).toBe(false);
    expect(ok("ftp://api.example.test")).toBe(false);
    expect(ok("https://api.example.test/")).toBe(false);
    expect(ok("https://api.example.test/api/v1")).toBe(false);
    expect(ok("https://api.example.test?x=1")).toBe(false);
    expect(ok("https://user@api.example.test")).toBe(false);
  });

  it("등록 코드는 128자까지만 받는다", () => {
    const payload = (code: string) => DeviceRegistrationQrPayload.safeParse({ serverUrl: "https://api.example.test", code }).success;
    expect(payload("c".repeat(128))).toBe(true);
    expect(payload("c".repeat(129))).toBe(false);
    expect(payload("")).toBe(false);
    const issued = { codeId: randomUUID(), location: "KITCHEN", label: "주방", expiresAt: at, serverTime: at };
    expect(DeviceRegistrationCodeCreateResponse.safeParse({ ...issued, code: "c".repeat(129) }).success).toBe(false);
  });

  it("다른 칸(대상자 이름 등)이 있으면 거부한다", () => {
    expect(DeviceRegistrationQrPayload.safeParse({ serverUrl: "https://api.example.test", code: "test-code", recipientName: "홍길동" }).success).toBe(false);
    expect(DeviceRegistrationQrPayload.safeParse({ serverUrl: "서버", code: "test-code" }).success).toBe(false);
  });
});

describe("등록 코드 상태 `GET /device-registration-codes/{codeId}`", () => {
  it("상태는 대기·사용됨·만료 셋이다", () => {
    expect(DeviceRegistrationCodeStatus.options).toEqual(["PENDING", "USED", "EXPIRED"]);
  });

  it("대기 중이면 기기가 없고, 사용됨이면 등록된 기기를 싣는다", () => {
    const base = { codeId: randomUUID(), recipientId: randomUUID(), expiresAt: at, serverTime: at };
    expect(DeviceRegistrationCodeStatusResponse.parse({ ...base, status: "PENDING", usedAt: null, device: null }).device).toBeNull();
    const used = DeviceRegistrationCodeStatusResponse.parse({ ...base, status: "USED", usedAt: at, device: { id: device.id, location: "BEDROOM", label: "안방" } });
    expect(used.device?.id).toBe(device.id);
  });
});

describe("기기 목록", () => {
  it("담당자·관리자 공통 항목을 읽는다", () => {
    expect(DeviceListItem.parse(device)).toEqual(device);
    expect(DeviceListItem.safeParse({ ...device, status: "ONLINE" }).success).toBe(false);
  });

  it("데모 모드 허용 여부는 빠지면 안 된다 (#162)", () => {
    const withoutDemo: Partial<typeof device> = { ...device };
    delete withoutDemo.isDemoModeAllowed;
    expect(DeviceListItem.safeParse(withoutDemo).success).toBe(false);
    expect(DeviceListItem.parse({ ...device, isDemoModeAllowed: true }).isDemoModeAllowed).toBe(true);
  });

  it("관리자 전체 목록은 대상자 번호와 이름이 있어야 한다", () => {
    expect(AdminDeviceListItem.safeParse(device).success).toBe(false);
    expect(AdminDeviceListItem.parse({ ...device, recipientCode: "RC-TEST01", recipientName: "시험 대상자" }).recipientCode).toBe("RC-TEST01");
  });
});

describe("위치 라벨 수정 `PATCH /devices/{deviceId}`", () => {
  it("위치나 표시 이름 가운데 하나는 있어야 한다", () => {
    expect(DeviceUpdateRequest.safeParse({}).success).toBe(false);
    expect(DeviceUpdateRequest.parse({ label: "거실" })).toEqual({ label: "거실" });
    expect(DeviceUpdateRequest.parse({ location: "LIVING_ROOM" })).toEqual({ location: "LIVING_ROOM" });
  });

  it("데모 모드 허용만 보내도 된다 (#162)", () => {
    expect(DeviceUpdateRequest.parse({ isDemoModeAllowed: true })).toEqual({ isDemoModeAllowed: true });
    expect(DeviceUpdateRequest.parse({ isDemoModeAllowed: false })).toEqual({ isDemoModeAllowed: false });
    expect(DeviceUpdateRequest.safeParse({ isDemoModeAllowed: "true" }).success).toBe(false);
  });
});

describe("토큰 폐기 `POST /devices/{deviceId}/revocation`", () => {
  it("폐기 응답의 상태는 `REVOKED`뿐이다", () => {
    expect(DeviceRevocationResponse.parse({ id: device.id, status: "REVOKED", revokedAt: at }).status).toBe("REVOKED");
    expect(DeviceRevocationResponse.safeParse({ id: device.id, status: "ACTIVE", revokedAt: at }).success).toBe(false);
  });
});

describe("등록 코드 교환 `POST /devices` (이슈 #517)", () => {
  const request = { code: "c".repeat(43), fcmToken: "fcm-token-sample", appVersion: "1.0.0" };
  const response = {
    deviceId: randomUUID(),
    deviceToken: "device-token-sample",
    location: "BEDROOM",
    label: "안방",
    recipient: { name: "홍길동", addressRegion: "서울특별시 종로구 사직동" },
    serverTime: at,
  };

  it("요청이 정상 값이면 통과하고, 모르는 필드는 거부한다", () => {
    expect(DeviceRegistrationRequest.safeParse(request).success).toBe(true);
    expect(DeviceRegistrationRequest.safeParse({ ...request, extra: 1 }).success).toBe(false);
  });

  it("code가 빈 문자열이거나 129자이면 거부하고 128자는 받는다", () => {
    expect(DeviceRegistrationRequest.safeParse({ ...request, code: "" }).success).toBe(false);
    expect(DeviceRegistrationRequest.safeParse({ ...request, code: "c".repeat(129) }).success).toBe(false);
    expect(DeviceRegistrationRequest.safeParse({ ...request, code: "c".repeat(128) }).success).toBe(true);
  });

  it("fcmToken은 null이면 통과하고, 빠지거나 빈 문자열·4097자이면 거부한다", () => {
    expect(DeviceRegistrationRequest.safeParse({ ...request, fcmToken: null }).success).toBe(true);
    for (const fcmToken of ["", "f".repeat(4097)]) expect(DeviceRegistrationRequest.safeParse({ ...request, fcmToken }).success, String(fcmToken.length)).toBe(false);
    expect(DeviceRegistrationRequest.safeParse({ ...request, fcmToken: "f".repeat(4096) }).success).toBe(true);
    const withoutFcm: Record<string, unknown> = { ...request };
    delete withoutFcm.fcmToken;
    expect(DeviceRegistrationRequest.safeParse(withoutFcm).success).toBe(false);
  });

  it("appVersion이 주.부.수가 아니거나 빠지면 거부한다", () => {
    for (const appVersion of ["1.2", "1.2.0-beta", "v1.2.0", ""]) expect(DeviceRegistrationRequest.safeParse({ ...request, appVersion }).success, appVersion).toBe(false);
    const withoutVersion: Record<string, unknown> = { ...request };
    delete withoutVersion.appVersion;
    expect(DeviceRegistrationRequest.safeParse(withoutVersion).success).toBe(false);
  });

  it("응답이 정상 값이면 통과한다", () => {
    expect(DeviceRegistrationResponse.safeParse(response).success).toBe(true);
  });

  it("응답에서 필수 필드가 하나라도 빠지면 거부한다", () => {
    for (const key of ["deviceId", "deviceToken", "location", "label", "recipient", "serverTime"]) {
      const rest: Record<string, unknown> = { ...response };
      delete rest[key];
      expect(DeviceRegistrationResponse.safeParse(rest).success, key).toBe(false);
    }
    for (const key of ["name", "addressRegion"]) {
      const recipient: Record<string, unknown> = { ...response.recipient };
      delete recipient[key];
      expect(DeviceRegistrationResponse.safeParse({ ...response, recipient }).success, `recipient.${key}`).toBe(false);
    }
  });

  it("recipient.name·addressRegion이 빈 문자열이면 거부하고 한 글자 이상이면 통과한다", () => {
    for (const key of ["name", "addressRegion"]) {
      const empty = { ...response, recipient: { ...response.recipient, [key]: "" } };
      expect(DeviceRegistrationResponse.safeParse(empty).success, `recipient.${key} 빈 값`).toBe(false);
      const oneChar = { ...response, recipient: { ...response.recipient, [key]: "가" } };
      expect(DeviceRegistrationResponse.safeParse(oneChar).success, `recipient.${key} 한 글자`).toBe(true);
    }
  });
});

const sha256 = "3f6c0a9e1b2d4c5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6";

describe("감지 설정 응답 DeviceConfigResponse (F-DEV-06, 06장 3-9, #95)", () => {
  const config = {
    configVersion: "c1a2b3c4d5e6",
    profile: "operation",
    minSupportedAppVersion: null,
    device: { location: "LIVING_ROOM", label: "거실", floorLineY: 0.82, isDemoModeAllowed: false },
    recipient: { sleepStart: "22:00", sleepEnd: "06:00", isLiveVideoConsented: true },
    detection: {
      lying: {
        torsoAngleDeg: 60,
        stillWindowSec: 60,
        stillMoveRatio: 0.05,
        baselineRatio: 2,
        baselineDays: 7,
        sleepStillMin: 120,
        afterRecoveryStillMin: 5,
        floorMarginRatio: 0.1,
        floorStillMin: 5,
        nonBedroomStillMin: 10,
        daytimeStillMin: 30,
      },
      fall: {
        scoreThreshold: 70,
        highScoreThreshold: 70,
        clipBeforeSec: 10,
        timeContextWeight: 10,
        hipDropWindowSec: 0.5,
        hipDropRatio: 0.3,
        torsoChangeDeg: 50,
        torsoChangeWindowSec: 1,
        stillAfterLyingSec: 30,
        weightHipDrop: 30,
        weightTorsoChange: 25,
        weightBoxFlip: 12,
        weightStill: 15,
      },
      posture: { standingTorsoDeg: 30, standingThighRatio: 0.7, voteWindowSec: 0.5, minLandmarkConfidence: 0.5 },
      alert: { stillConfirmSec: 30, recoveryHoldSec: 5 },
      device: {
        heartbeatIntervalSec: 60,
        landmarkBatchIntervalMin: 60,
        inferenceFps: 15,
        thermalFpsSteps: [10, 5],
        clockSkewMaxSec: 30,
        configPollMin: 60,
        darkLumaThreshold: 40,
        darkConfirmSec: 10,
        highTempC: 45,
        cameraFailMin: 5,
        statePollSec: 60,
        statePollIncidentSec: 30,
        incidentUnreachableStopMin: 30,
      },
      incident: { skeletonStreamFps: 5 },
      shadow: { recordThreshold: 0.58, recordMinIntervalSec: 300, recordMaxPerDay: 20 },
    },
  };

  it("예시 응답을 받는다. 바닥 기준선과 최소 지원 버전은 null을 허용한다", () => {
    expect(DeviceConfigResponse.safeParse(config).success).toBe(true);
    expect(DeviceConfigResponse.safeParse({ ...config, minSupportedAppVersion: "1.2.0", device: { ...config.device, floorLineY: null } }).success).toBe(true);
  });

  it("감지 값은 하나라도 빠지거나 null이면 거부한다(감지 앱에 기본값이 없음)", () => {
    for (const [section, values] of Object.entries(config.detection)) {
      for (const key of Object.keys(values)) {
        const missing: Record<string, unknown> = { ...values };
        delete missing[key];
        expect(DeviceConfigResponse.safeParse({ ...config, detection: { ...config.detection, [section]: missing } }).success, `${section}.${key}`).toBe(false);
        expect(DeviceConfigResponse.safeParse({ ...config, detection: { ...config.detection, [section]: { ...values, [key]: null } } }).success, `${section}.${key} null`).toBe(false);
      }
    }
  });

  it("섀도 모델 해시는 선택이고 null을 허용한다. 값이 있으면 16진수 소문자 64자만 받는다(#651)", () => {
    const withHash = (modelSha256: unknown) => ({ ...config, detection: { ...config.detection, shadow: { ...config.detection.shadow, modelSha256 } } });
    // 칸이 없는 응답(이 칸을 주기 전의 서버)
    expect(DeviceConfigResponse.safeParse(config).success).toBe(true);
    expect(DeviceConfigResponse.safeParse(withHash(null)).success).toBe(true);
    const parsed = DeviceConfigResponse.parse(withHash(sha256));
    expect(parsed.detection.shadow.modelSha256).toBe(sha256);
    for (const bad of [sha256.toUpperCase(), sha256.slice(0, 12), `${sha256}0`, "", 1]) {
      expect(DeviceConfigResponse.safeParse(withHash(bad)).success, String(bad)).toBe(false);
    }
  });

  it("`recipient.status`는 선택이다. 칸이 없는 옛 응답은 ACTIVE로 읽고 RecipientStatus 값만 받는다 (부록 B 356번, #953)", () => {
    const withStatus = (status: unknown) => ({ ...config, recipient: { ...config.recipient, status } });
    // 칸이 없는 응답(이 칸을 주기 전의 서버). 감지 앱은 `ACTIVE`로 읽습니다.
    expect(DeviceConfigResponse.parse(config).recipient.status).toBeUndefined();
    for (const status of ["PREPARING", "ACTIVE", "INACTIVE"]) expect(DeviceConfigResponse.parse(withStatus(status)).recipient.status).toBe(status);
    for (const bad of [null, "RUNNING", 1]) expect(DeviceConfigResponse.safeParse(withStatus(bad)).success, String(bad)).toBe(false);
  });

  it("`fall.requireLying`은 선택이다. 칸이 없는 옛 응답도 받고 불리언만 받는다(#672)", () => {
    const withRequireLying = (requireLying: unknown) => ({ ...config, detection: { ...config.detection, fall: { ...config.detection.fall, requireLying } } });
    // 칸이 없는 응답(이 칸을 주기 전의 서버). 감지 앱은 `true`로 읽습니다.
    expect(DeviceConfigResponse.parse(config).detection.fall.requireLying).toBeUndefined();
    expect(DeviceConfigResponse.parse(withRequireLying(false)).detection.fall.requireLying).toBe(false);
    expect(DeviceConfigResponse.parse(withRequireLying(true)).detection.fall.requireLying).toBe(true);
    for (const bad of [null, "false", 0]) expect(DeviceConfigResponse.safeParse(withRequireLying(bad)).success, String(bad)).toBe(false);
  });

  it("`fall.clipAfterSec`은 선택이다. 칸이 없는 옛 응답도 받고 0 이상 정수만 받는다(#785)", () => {
    const withClipAfter = (clipAfterSec: unknown) => ({ ...config, detection: { ...config.detection, fall: { ...config.detection.fall, clipAfterSec } } });
    // 칸이 없는 응답(이 칸을 주기 전의 서버). 감지 앱은 0으로 읽습니다.
    expect(DeviceConfigResponse.parse(config).detection.fall.clipAfterSec).toBeUndefined();
    expect(DeviceConfigResponse.parse(withClipAfter(5)).detection.fall.clipAfterSec).toBe(5);
    expect(DeviceConfigResponse.parse(withClipAfter(0)).detection.fall.clipAfterSec).toBe(0);
    for (const bad of [null, "5", -1, 1.5]) expect(DeviceConfigResponse.safeParse(withClipAfter(bad)).success, String(bad)).toBe(false);
  });

  it("`live`(영상 송출 화질)는 선택 구역이다. 칸이 없는 옛 응답도 받고, 있으면 세 칸 모두 양의 정수여야 한다 (부록 B 365번, #1019)", () => {
    const live = { videoWidth: 640, videoHeight: 480, videoFps: 15 };
    const withLive = (value: unknown) => ({ ...config, detection: { ...config.detection, live: value } });
    // 구역이 없는 응답(이 구역을 주기 전의 서버). 감지 앱은 640·480·15로 읽습니다.
    expect(DeviceConfigResponse.parse(config).detection.live).toBeUndefined();
    expect(DeviceConfigResponse.parse(withLive(live)).detection.live).toEqual(live);
    expect(DeviceConfigResponse.safeParse(withLive(null)).success).toBe(false);
    for (const key of Object.keys(live)) {
      const missing: Record<string, unknown> = { ...live };
      delete missing[key];
      expect(DeviceConfigResponse.safeParse(withLive(missing)).success, `${key} 없음`).toBe(false);
      for (const bad of [null, 0, -1, 1.5, "15"]) expect(DeviceConfigResponse.safeParse(withLive({ ...live, [key]: bad })).success, `${key} ${String(bad)}`).toBe(false);
    }
  });

  it("`live.streamResumeHoldSec`(느려짐 뒤 재개 지연)는 선택 칸이다. 없으면 받고, 있으면 양의 정수여야 한다 (03 F-DET-07, #1017)", () => {
    const live = { videoWidth: 640, videoHeight: 480, videoFps: 15 };
    const withLive = (value: unknown) => ({ ...config, detection: { ...config.detection, live: value } });
    // 칸이 없는 응답(이 칸을 주기 전의 서버). 감지 앱은 느려져도 송출을 멈추지 않습니다.
    expect(DeviceConfigResponse.parse(withLive(live)).detection.live?.streamResumeHoldSec).toBeUndefined();
    expect(DeviceConfigResponse.parse(withLive({ ...live, streamResumeHoldSec: 120 })).detection.live?.streamResumeHoldSec).toBe(120);
    for (const bad of [null, 0, -1, 1.5, "120"]) {
      expect(DeviceConfigResponse.safeParse(withLive({ ...live, streamResumeHoldSec: bad })).success, String(bad)).toBe(false);
    }
  });

  it("발열 기준 온도는 30~100의 정수, 카메라 실패 기준은 양의 정수만 받는다(#118)", () => {
    const withDevice = (patch: Record<string, unknown>) => ({ ...config, detection: { ...config.detection, device: { ...config.detection.device, ...patch } } });
    expect(DeviceConfigResponse.safeParse(withDevice({ highTempC: 30 })).success).toBe(true);
    expect(DeviceConfigResponse.safeParse(withDevice({ highTempC: 100 })).success).toBe(true);
    for (const bad of [29, 101, 45.5, "45"]) expect(DeviceConfigResponse.safeParse(withDevice({ highTempC: bad })).success, `highTempC ${String(bad)}`).toBe(false);
    for (const bad of [0, -1, 1.5, "5"]) expect(DeviceConfigResponse.safeParse(withDevice({ cameraFailMin: bad })).success, `cameraFailMin ${String(bad)}`).toBe(false);
  });

  it("최소 지원 버전은 주.부.수 형식만, 취침 시각은 HH:mm만 받는다", () => {
    expect(DeviceConfigResponse.safeParse({ ...config, minSupportedAppVersion: "1.2" }).success).toBe(false);
    expect(DeviceConfigResponse.safeParse({ ...config, recipient: { ...config.recipient, sleepStart: "22:00:00" } }).success).toBe(false);
  });
});

describe("섀도 모델 받기 응답 DeviceShadowModelResponse (F-DET-02, 06장 3-9, #651)", () => {
  // 시험용 가상 주소입니다. 실제 버킷 이름이 아닙니다.
  const response = { url: "https://example.invalid/models/fall-shadow/x.onnx?X-Amz-Signature=test", sha256 };

  it("https URL과 64자 해시를 받는다", () => {
    expect(DeviceShadowModelResponse.safeParse(response).success).toBe(true);
  });

  it("http URL, 빠진 칸, null, 형식이 틀린 해시는 거부한다", () => {
    expect(DeviceShadowModelResponse.safeParse({ ...response, url: "http://example.invalid/x.onnx" }).success).toBe(false);
    expect(DeviceShadowModelResponse.safeParse({ ...response, url: "not a url" }).success).toBe(false);
    for (const key of ["url", "sha256"] as const) {
      const missing: Record<string, unknown> = { ...response };
      delete missing[key];
      expect(DeviceShadowModelResponse.safeParse(missing).success, key).toBe(false);
      expect(DeviceShadowModelResponse.safeParse({ ...response, [key]: null }).success, `${key} null`).toBe(false);
    }
    expect(DeviceShadowModelResponse.safeParse({ ...response, sha256: sha256.slice(0, 12) }).success).toBe(false);
  });
});

describe("상태 조회 응답 DeviceStateResponse (F-DET-07 4번, 06장 2-3, #122)", () => {
  const stream = { roomName: "incident-1", url: "wss://live.example.test", token: "publish-only" };
  const state = { incidentMode: true, incidentId: randomUUID(), recoveryPending: false, recheckRequestId: randomUUID(), stream };

  it("사건 모드와 재확인 요청 번호를 받고, 사건이 없으면 null을 받는다", () => {
    expect(DeviceStateResponse.safeParse(state).success).toBe(true);
    expect(DeviceStateResponse.safeParse({ ...state, incidentMode: false, incidentId: null, recheckRequestId: null, stream: null }).success).toBe(true);
  });

  it("송출 지시는 방 이름·주소·토큰이 모두 있어야 한다 (F-LIVE-03, #185)", () => {
    for (const key of Object.keys(stream)) {
      const rest = Object.fromEntries(Object.entries(stream).filter(([name]) => name !== key));
      expect(DeviceStateResponse.safeParse({ ...state, stream: rest }).success, `stream.${key} 빠짐`).toBe(false);
      expect(DeviceStateResponse.safeParse({ ...state, stream: { ...stream, [key]: "" } }).success, `stream.${key} 빈 값`).toBe(false);
    }
  });

  it("빠진 칸, 불리언이 아닌 값, UUID가 아닌 번호는 거부한다", () => {
    for (const key of Object.keys(state)) {
      const rest = Object.fromEntries(Object.entries(state).filter(([name]) => name !== key));
      expect(DeviceStateResponse.safeParse(rest).success, `${key} 빠짐`).toBe(false);
    }
    expect(DeviceStateResponse.safeParse({ ...state, incidentMode: "true" }).success).toBe(false);
    expect(DeviceStateResponse.safeParse({ ...state, incidentId: "incident-1" }).success).toBe(false);
    expect(DeviceStateResponse.safeParse({ ...state, recheckRequestId: "request-1" }).success).toBe(false);
  });
});

describe("상태 조회 쿼리 DeviceStateQuery (F-ESC-11, 06장 2-3, #177)", () => {
  const recheckRequestId = randomUUID();

  it("평소 호출은 칸이 없고, 사건 모드는 자세 요약만 또는 요청 번호·순번과 함께 싣는다", () => {
    expect(DeviceStateQuery.safeParse({}).success).toBe(true);
    expect(DeviceStateQuery.parse({ posture: "LYING" })).toEqual({ posture: "LYING" });
    // 쿼리 문자열의 순번은 숫자로 바꿉니다.
    expect(DeviceStateQuery.parse({ posture: "SIT_OR_STAND", recheckRequestId, seq: "3" })).toEqual({ posture: "SIT_OR_STAND", recheckRequestId, seq: 3 });
    expect(DeviceStateQuery.safeParse({ posture: "NOT_VISIBLE", recheckRequestId, seq: "0" }).success).toBe(true);
  });

  it("요약이 아닌 자세, UUID가 아닌 요청 번호, 음수·소수 순번은 거부한다", () => {
    expect(DeviceStateQuery.safeParse({ posture: "STANDING" }).success).toBe(false);
    expect(DeviceStateQuery.safeParse({ posture: "LYING", recheckRequestId: "request-1", seq: "1" }).success).toBe(false);
    expect(DeviceStateQuery.safeParse({ posture: "LYING", recheckRequestId, seq: "-1" }).success).toBe(false);
    expect(DeviceStateQuery.safeParse({ posture: "LYING", recheckRequestId, seq: "1.5" }).success).toBe(false);
  });

  it("요청 번호를 실으면 순번과 자세 요약도 싣는다. 순번만 싣는 것은 받는다(재확인 중이 아닐 때)", () => {
    expect(DeviceStateQuery.safeParse({ posture: "LYING", recheckRequestId }).success).toBe(false);
    expect(DeviceStateQuery.safeParse({ recheckRequestId, seq: "1" }).success).toBe(false);
    expect(DeviceStateQuery.parse({ posture: "LYING", seq: "3" })).toEqual({ posture: "LYING", seq: 3 });
  });

  it("좌표 칸은 받지 않는다(실어도 버린다)", () => {
    expect(DeviceStateQuery.parse({ posture: "LYING", lm: "[[0,0,0]]" })).toEqual({ posture: "LYING" });
  });
});

describe("바닥 기준선 저장 DeviceCalibrationRequest·Response (F-DEV-03, 06장 2-3, #174)", () => {
  it("0~1 비율을 받는다(양 끝 포함)", () => {
    for (const floorLineY of [0, 0.82, 1]) {
      expect(DeviceCalibrationRequest.safeParse({ floorLineY }).success, String(floorLineY)).toBe(true);
      expect(DeviceCalibrationResponse.safeParse({ floorLineY }).success, String(floorLineY)).toBe(true);
    }
  });

  it("범위 밖 값, 숫자가 아닌 값, null, 빠진 칸은 거부한다", () => {
    for (const floorLineY of [-0.01, 1.01, 82, "0.8", null]) {
      expect(DeviceCalibrationRequest.safeParse({ floorLineY }).success, String(floorLineY)).toBe(false);
    }
    expect(DeviceCalibrationRequest.safeParse({}).success).toBe(false);
  });
});
