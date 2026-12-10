// 관리자 모의 낙상 API의 요청·응답 형식 (명세 02 F-ADM-05, 06장 2-6·3-11, 부록 B 297번, 이슈 #415).
// `GET /mock-fall-targets`(스위치 상태와 고를 수 있는 시뮬레이터 기기), `POST /mock-falls`(모의 낙상 보내기). 둘 다 관리자(AD)만 부릅니다.
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// - 대상 기기는 시뮬레이터 기기(`devices.is_simulator`), "데모 모드 허용" 켜짐, 기기·대상자 `ACTIVE`인 것만입니다. 대상자 이름은 싣지 않고 대상자 번호만 싣습니다.
// - 스위치(환경변수 `MOCK_FALL_ENABLED`)가 꺼져 있으면 목록은 `enabled: false`와 빈 배열이고, 보내기는 403 `MOCK_FALL_DISABLED`입니다.
// - 응답에 기기 토큰, 토큰 ID, 서명 비밀값, 서버가 만든 특징값·좌표를 싣지 않습니다.
// - 권한 범위(관리자 한 명이 실제 알림을 일으키는 것)는 보안 확인 전입니다(부록 B 299번).
import { z } from "zod";
import { Uuid } from "../common.js";
import { IncidentStatus, MockFallScenario } from "../enums/index.js";

// ── 목록 `GET /mock-fall-targets` ──

/** 고를 수 있는 시뮬레이터 기기 한 대. `activeIncidentId`는 그 대상자의 끝나지 않은 사건 ID이고 없으면 `null`입니다(있으면 화면이 고를 수 없게 하고 그 사건으로 가는 링크를 둡니다). */
export const MockFallTargetDevice = z.looseObject({
  deviceId: Uuid,
  /** 기기의 위치 라벨(`devices.label`) */
  label: z.string(),
  /** 대상자 번호(`recipients.recipient_code`). 대상자 이름은 싣지 않습니다. */
  recipientCode: z.string(),
  activeIncidentId: Uuid.nullable(),
});
export type MockFallTargetDevice = z.infer<typeof MockFallTargetDevice>;

/** `GET /mock-fall-targets`의 `data`. `enabled`가 거짓이면 `devices`는 빈 배열입니다. */
export const MockFallTargetsResponse = z.looseObject({
  enabled: z.boolean(),
  devices: z.array(MockFallTargetDevice),
});
export type MockFallTargetsResponse = z.infer<typeof MockFallTargetsResponse>;

// ── 보내기 `POST /mock-falls` ──

/**
 * 요청 본문. `scenario`는 필수이고 `LYING`·`RECOVER`만 받습니다(각본 없는 선택지는 두지 않음, 부록 B 295번).
 * 다른 값이거나 `deviceId`가 UUID 형식이 아니면 400 `VALIDATION_FAILED`입니다. 같은 요청을 다시 보내도 중복 방지 키는 없고,
 * 두 번째는 첫 사건이 끝나지 않았으므로 409 `MOCK_FALL_INCIDENT_IN_PROGRESS`입니다.
 */
export const MockFallRequest = z.object({
  deviceId: Uuid,
  scenario: MockFallScenario,
});
export type MockFallRequest = z.infer<typeof MockFallRequest>;

/** 보내기 응답 `201`의 `data`. 만든 사건입니다. `status`는 처음 상태(`NOTIFYING_1ST`)입니다. */
export const MockFallResponse = z.looseObject({
  incidentId: Uuid,
  displayNo: z.string(),
  scenario: MockFallScenario,
  status: IncidentStatus,
});
export type MockFallResponse = z.infer<typeof MockFallResponse>;

/** 409 `MOCK_FALL_INCIDENT_IN_PROGRESS`의 `details`. 끝나지 않은 사건(동시에 들어온 요청이 병합된 경우는 병합된 사건)의 ID입니다. */
export const MockFallInProgressDetails = z.object({ incidentId: Uuid });
export type MockFallInProgressDetails = z.infer<typeof MockFallInProgressDetails>;

// ── 사건 응답의 모의 표시 ──

/**
 * 관리자에게 주는 사건 목록·상세의 `mockFall`(06장 3-11). 모의 낙상 사건이면 각본과 누른 관리자(`users.id`), 아니면 `null`입니다.
 * `AD-060`의 "모의 낙상" 배지에 씁니다. 담당자·보호자 응답에는 키를 싣지 않고, 기존 `isTest`로 "테스트" 배지만 보입니다.
 */
export const IncidentMockFall = z.looseObject({
  scenario: MockFallScenario,
  requestedBy: Uuid,
});
export type IncidentMockFall = z.infer<typeof IncidentMockFall>;
