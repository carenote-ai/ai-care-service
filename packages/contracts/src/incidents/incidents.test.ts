import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ERRORS } from "../errors/index.js";
import { without } from "../test-helpers.js";
import {
  TIMELINE_NOTE_TEXT_MAX,
  TimelineNoteCreateRequest,
  TimelineNoteCreateResponse,
  ACTION_MEMO_MAX_LENGTH,
  ActionRequest,
  ActionResponse,
  CLIENT_REQUEST_ID_MAX_LENGTH,
  ContactViewExtensionResponse,
  LiveExtensionResponse,
  LiveTokenResponse,
  StateConfirmationResponse,
  EmergencyCallDetail,
  EmergencyCallListItem,
  EmergencyCallListQuery,
  EmergencyCallResult,
  GuardianIncidentDetail,
  IncidentAlreadyClosedDetails,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListQuery,
  IncidentNotClosedDetails,
  IncidentOutcomeRequest,
  IncidentOutcomeResponse,
  IncidentReopeningResponse,
  OutcomeClassifiableStatus,
} from "./index.js";

const at = "2026-12-08T14:32:10+09:00";
// 시험용 가짜 값. 실제 사람·주소·전화번호가 아닙니다.
const camera = { deviceId: randomUUID(), label: "거실", location: "LIVING_ROOM", isTracking: true };
const listItem = {
  id: randomUUID(),
  displayNo: "FALL-20261208-0003",
  type: "FALL",
  status: "NOTIFYING_1ST",
  isTest: false,
  detectedAt: at,
  recipient: { id: randomUUID(), name: "가상대상자01" },
  cameras: [camera],
  chain: { step: 1, timer: "READ", dueAt: at },
  action: null,
  outcome: null,
  emergencyCall: null,
  closeMethod: null,
  myPermissions: { view: "RESPONSE", contactViewUntil: null },
};
const detail = {
  id: randomUUID(),
  displayNo: "FALL-20261208-0003",
  type: "FALL",
  status: "NOTIFYING_1ST",
  escalationMode: "CHAIN",
  isTest: false,
  detectedAt: at,
  recipient: { id: randomUUID(), name: "가상대상자01", age: 84, gender: "여", addressRegion: "가상동", addressDetail: "가상로 1, 101호", addressError: false, phone: "010-0000-0000" },
  cameras: [camera],
  detection: { score: 82, verification: "OK", features: { hipDropSpeed: 1.8, isLying: true } },
  chain: { step: 1, timer: "READ", dueAt: at, recheckResult: null, observation: { isRealtimeOk: true, postureSummary: null } },
  guardian: { isAlertEnabled: true, readAt: null },
  live: { expiresAt: at, isVideoAvailable: true },
  action: null,
  outcome: null,
  close: null,
  emergencyCall: null,
  lateBySec: null,
  resumedAt: null,
  assignees: [{ order: 1, name: "가상담당자01" }],
  lying: null,
  report: null,
  myNotification: { id: randomUUID(), step: 1 },
  myPermissions: { canAct: true, canExtendLive: false, view: "RESPONSE", contactViewUntil: null, canExtendContactView: false, call119Until: null },
};

describe("IncidentListQuery (GET /incidents)", () => {
  it("아무것도 보내지 않으면 limit 20이고 거르기가 없다", () => {
    expect(IncidentListQuery.parse({})).toEqual({ limit: 20 });
  });

  it("status는 하나만 보내도 여러 번 보내도 배열로 읽는다", () => {
    expect(IncidentListQuery.parse({ status: "RESOLVED" }).status).toEqual(["RESOLVED"]);
    expect(IncidentListQuery.parse({ status: ["NOTIFYING_1ST", "RECOVERY_PENDING"] }).status).toEqual(["NOTIFYING_1ST", "RECOVERY_PENDING"]);
    expect(IncidentListQuery.safeParse({ status: "DETECTED" }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ status: [] }).success).toBe(false);
  });

  it("종류·기간·대상자·isTest·커서를 받는다", () => {
    const parsed = IncidentListQuery.parse({ type: "HELP_REQUEST", from: "2026-12-01T00:00:00+09:00", to: "2026-12-08T00:00:00+09:00", recipientId: randomUUID(), isTest: "false", cursor: "abc", limit: "50" });
    expect(parsed).toMatchObject({ type: "HELP_REQUEST", isTest: false, limit: 50, cursor: "abc" });
    expect(IncidentListQuery.safeParse({ type: "SPAM" }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ recipientId: "r-1" }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ from: "어제" }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ isTest: "yes" }).success).toBe(false);
  });

  it("limit은 1~100이고 기간은 from이 to보다 앞이어야 한다", () => {
    expect(IncidentListQuery.safeParse({ limit: 0 }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ limit: 101 }).success).toBe(false);
    expect(IncidentListQuery.safeParse({ limit: 100 }).success).toBe(true);
    const range = IncidentListQuery.safeParse({ from: "2026-12-08T00:00:00+09:00", to: "2026-12-08T00:00:00+09:00" });
    expect(range.success).toBe(false);
    expect(range.error?.issues[0]?.path).toEqual(["to"]);
  });

  it("오프셋 쿼리는 계약에 없다", () => {
    expect(Object.keys(IncidentListQuery.parse({ offset: "20" } as never))).not.toContain("offset");
  });
});

describe("IncidentListItem", () => {
  it("사건 상세의 필드 이름을 쓴 한 줄을 받는다", () => {
    expect(IncidentListItem.safeParse(listItem).success).toBe(true);
    expect(IncidentListItem.safeParse({ ...listItem, action: { actionType: "ON_SITE", actedAt: at }, outcome: "REAL_FALL", myPermissions: { view: "RECORD", contactViewUntil: at } }).success).toBe(true);
  });

  it("view와 상태는 정해진 값만 받는다", () => {
    expect(IncidentListItem.safeParse({ ...listItem, myPermissions: { view: "LIVE", contactViewUntil: null } }).success).toBe(false);
    expect(IncidentListItem.safeParse({ ...listItem, status: "DETECTED" }).success).toBe(false);
    expect(IncidentListItem.safeParse(without(listItem, "myPermissions")).success).toBe(false);
  });

  it("끝난 사건에도 119 접수의 사유와 접수 여부를 싣고, 칸이 없거나 사유가 정해진 값이 아니면 거부한다", () => {
    const escalatedThenActed = { ...listItem, status: "RESOLVED", action: { actionType: "ON_SITE", actedAt: at }, emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true } };
    expect(IncidentListItem.safeParse(escalatedThenActed).success).toBe(true);
    expect(IncidentListItem.safeParse({ ...escalatedThenActed, emergencyCall: { trigger: "MANUAL", isAccepted: false } }).success).toBe(true);
    expect(IncidentListItem.safeParse({ ...escalatedThenActed, emergencyCall: { trigger: "AUTO", isAccepted: true } }).success).toBe(false);
    expect(IncidentListItem.safeParse(without(listItem, "emergencyCall")).success).toBe(false);
  });

  it("종료 수단 closeMethod는 정해진 값이나 null이고, 칸이 없으면 거부한다", () => {
    expect(IncidentListItem.safeParse({ ...listItem, status: "RESOLVED", closeMethod: "NEW_INCIDENT" }).success).toBe(true);
    expect(IncidentListItem.safeParse({ ...listItem, closeMethod: "SOMETHING_ELSE" }).success).toBe(false);
    expect(IncidentListItem.safeParse(without(listItem, "closeMethod")).success).toBe(false);
  });

  it("카메라는 isTracking(bool)을 싣는다", () => {
    expect(IncidentListItem.safeParse({ ...listItem, cameras: [without(camera, "isTracking")] }).success).toBe(false);
  });
});

describe("IncidentDetail", () => {
  it("명세 06장 3-4의 필드와 myPermissions·assignees·isTracking·emergencyCall·lateBySec·resumedAt을 받는다", () => {
    expect(IncidentDetail.safeParse(detail).success).toBe(true);
    const ended = {
      ...detail,
      status: "RESOLVED",
      action: { id: randomUUID(), actionType: "ON_SITE", actedBy: randomUUID(), actedByName: "가상담당자02", actedAt: at },
      close: { closeMethod: "VISIT", closedAt: at, closedBy: randomUUID(), linkedIncidentId: null },
      emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true, acceptedAt: at },
      lateBySec: 120,
      resumedAt: at,
      lying: { rule: "FLOOR", since: at },
      report: { id: randomUUID(), status: "PENDING_REVIEW" },
      myPermissions: { canAct: true, canExtendLive: false, view: "RESPONSE", contactViewUntil: at, canExtendContactView: true, call119Until: null },
    };
    expect(IncidentDetail.safeParse(ended).success).toBe(true);
    expect(IncidentDetail.safeParse({ ...ended, emergencyCall: { isAccepted: true, acceptedAt: at } }).success).toBe(false);
  });

  it("주소를 풀지 못하면 addressDetail은 null이고 addressError가 참이다", () => {
    expect(IncidentDetail.safeParse({ ...detail, recipient: { ...detail.recipient, addressDetail: null, addressError: true } }).success).toBe(true);
  });

  it("주소를 열 수 없을 때는 addressDetail·phone·addressError 키가 없어도 된다", () => {
    const closedRecipient = { id: detail.recipient.id, name: "가상대상자01", age: 84, gender: "여", addressRegion: "가상동" };
    const parsed = IncidentDetail.parse({ ...detail, recipient: closedRecipient, myPermissions: { ...detail.myPermissions, view: "RECORD" } });
    expect(parsed.recipient).not.toHaveProperty("addressDetail");
    expect(parsed.recipient).not.toHaveProperty("phone");
  });

  it("assignees의 order는 1이나 2이고 myPermissions의 키가 모두 있어야 한다", () => {
    expect(IncidentDetail.safeParse({ ...detail, assignees: [{ order: 3, name: "가상담당자03" }] }).success).toBe(false);
    for (const key of ["canAct", "canExtendLive", "view", "contactViewUntil", "canExtendContactView", "call119Until"] as const) {
      expect(IncidentDetail.safeParse({ ...detail, myPermissions: without(detail.myPermissions, key) }).success, key).toBe(false);
    }
  });

  it("myNotification은 알림 ID와 1·2차 단계이거나 null이고, 키가 없으면 거부한다", () => {
    expect(IncidentDetail.safeParse({ ...detail, myNotification: null }).success).toBe(true);
    expect(IncidentDetail.safeParse({ ...detail, myNotification: { id: randomUUID(), step: 2 } }).success).toBe(true);
    expect(IncidentDetail.safeParse({ ...detail, myNotification: { id: randomUUID(), step: 3 } }).success).toBe(false);
    expect(IncidentDetail.safeParse({ ...detail, myNotification: { id: "n-1", step: 1 } }).success).toBe(false);
    expect(IncidentDetail.safeParse(without(detail, "myNotification")).success).toBe(false);
  });

  it("도움 요청 사건은 점수가 null이다", () => {
    expect(IncidentDetail.safeParse({ ...detail, type: "HELP_REQUEST", detection: { score: null, verification: null, features: {} } }).success).toBe(true);
  });

  it("recovery(#1130)는 까닭과 시각이거나 null이고, 옛 서버처럼 키가 없어도 받는다", () => {
    for (const by of ["MOVEMENT", "STAFF_CONFIRMED"]) {
      expect(IncidentDetail.safeParse({ ...detail, status: "RECOVERY_PENDING", recovery: { by, at } }).success).toBe(true);
    }
    expect(IncidentDetail.safeParse({ ...detail, recovery: null }).success).toBe(true);
    expect(IncidentDetail.safeParse({ ...detail, recovery: { by: "UNKNOWN", at } }).success).toBe(false);
    expect(IncidentDetail.safeParse({ ...detail, recovery: { by: "MOVEMENT" } }).success).toBe(false);
  });

  it("오탐 취소(#179): reopenUntil과 reopenedFromId는 시각·사건 ID이거나 null이고, 옛 서버처럼 키가 없어도 받는다", () => {
    const original = randomUUID();
    const reopened = { ...detail, reopenedFromId: original, myPermissions: { ...detail.myPermissions, reopenUntil: at } };
    expect(IncidentDetail.parse(reopened).reopenedFromId).toBe(original);
    expect(IncidentDetail.safeParse({ ...detail, reopenedFromId: null, myPermissions: { ...detail.myPermissions, reopenUntil: null } }).success).toBe(true);
    expect(IncidentDetail.safeParse({ ...detail, reopenedFromId: "i-1" }).success).toBe(false);
    expect(IncidentDetail.safeParse({ ...detail, myPermissions: { ...detail.myPermissions, reopenUntil: "10분 뒤" } }).success).toBe(false);
  });
});

describe("IncidentReopeningResponse (#179)", () => {
  it("새 사건 ID와 원래 사건 ID가 모두 있어야 한다", () => {
    expect(IncidentReopeningResponse.safeParse({ incidentId: randomUUID(), reopenedFromId: randomUUID() }).success).toBe(true);
    expect(IncidentReopeningResponse.safeParse({ incidentId: randomUUID() }).success).toBe(false);
    expect(IncidentReopeningResponse.safeParse({ reopenedFromId: randomUUID() }).success).toBe(false);
    expect(IncidentReopeningResponse.safeParse({ incidentId: "new", reopenedFromId: randomUUID() }).success).toBe(false);
  });

  it("다시 열 수 없으면 409 INCIDENT_REOPEN_NOT_ALLOWED다", () => {
    expect(ERRORS.INCIDENT_REOPEN_NOT_ALLOWED.httpStatus).toBe(409);
  });
});

describe("IncidentClipsResponse", () => {
  const frame = { t: 0, posture: "STANDING", lm: Array.from({ length: 33 }, () => [0.5, 0.5, 0.9]) };
  const clip = { deviceId: randomUUID(), label: "거실", isDetected: true, fps: 15, startAt: at, frames: [frame], schemaVersion: 1, landmarkModel: "mediapipe-pose-33" };

  it("카메라별 좌표와 보존 기간 표시를 받는다", () => {
    expect(IncidentClipsResponse.safeParse({ isExpired: false, expiresAt: null, clips: [clip] }).success).toBe(true);
    expect(IncidentClipsResponse.safeParse({ isExpired: true, expiresAt: at, clips: [] }).success).toBe(true);
    expect(IncidentClipsResponse.safeParse({ isExpired: false, expiresAt: null, clips: [{ ...clip, deviceId: "d-1" }] }).success).toBe(false);
    expect(IncidentClipsResponse.safeParse({ expiresAt: null, clips: [] }).success).toBe(false);
  });
});

describe("StateConfirmationResponse (#129)", () => {
  it("풀었는지와 처리한 뒤 상태를 받는다", () => {
    expect(StateConfirmationResponse.safeParse({ incidentId: randomUUID(), isConfirmed: true, status: "RECOVERY_PENDING" }).success).toBe(true);
    expect(StateConfirmationResponse.safeParse({ incidentId: randomUUID(), isConfirmed: false, status: "NOTIFYING_2ND" }).success).toBe(true);
    expect(StateConfirmationResponse.safeParse({ isConfirmed: false, status: "NOTIFYING_2ND" }).success).toBe(false);
    expect(StateConfirmationResponse.safeParse({ incidentId: randomUUID(), isConfirmed: true, status: "EXPIRED" }).success).toBe(false);
    expect(StateConfirmationResponse.safeParse({ status: "RECOVERY_PENDING" }).success).toBe(false);
  });
});

describe("ContactViewExtensionResponse", () => {
  it("늘어난 마지막 시각과 연장한 횟수를 준다", () => {
    expect(ContactViewExtensionResponse.safeParse({ contactViewUntil: at, extendCount: 1 }).success).toBe(true);
    expect(ContactViewExtensionResponse.safeParse({ contactViewUntil: at, extendCount: 0 }).success).toBe(false);
    expect(ContactViewExtensionResponse.safeParse({ extendCount: 1 }).success).toBe(false);
  });
});

describe("실시간 열람 (F-LIVE-01, 06장 3-5)", () => {
  const skeleton = { wsTicket: "t-8f" };
  const video = { url: "wss://media.example.test", roomName: "incident-b0a7", token: "jwt" };

  it("토큰 응답은 영상이 있어도 없어도(video: null) 받는다", () => {
    expect(LiveTokenResponse.safeParse({ expiresAt: at, skeleton, video }).success).toBe(true);
    expect(LiveTokenResponse.safeParse({ expiresAt: at, skeleton, video: null }).success).toBe(true);
  });

  it("스켈레톤 티켓이나 만료 시각이 없으면 거부한다", () => {
    expect(LiveTokenResponse.safeParse({ expiresAt: at, video: null }).success).toBe(false);
    expect(LiveTokenResponse.safeParse({ skeleton, video: null }).success).toBe(false);
    expect(LiveTokenResponse.safeParse({ expiresAt: at, skeleton: { wsTicket: "" }, video: null }).success).toBe(false);
  });

  it("연장 응답은 새 만료 시각과 연장 횟수를 준다", () => {
    expect(LiveExtensionResponse.safeParse({ expiresAt: at, extendCount: 1 }).success).toBe(true);
    expect(LiveExtensionResponse.safeParse({ expiresAt: at, extendCount: 0 }).success).toBe(false);
  });

  it("오류 코드는 403 LIVE_ACCESS_EXPIRED, 409 LIVE_EXTEND_NOT_ALLOWED다", () => {
    expect(ERRORS.LIVE_ACCESS_EXPIRED.httpStatus).toBe(403);
    expect(ERRORS.LIVE_EXTEND_NOT_ALLOWED.httpStatus).toBe(409);
  });
});

describe("오류 코드", () => {
  it("열람 연장을 받을 수 없을 때는 409 CONTACT_VIEW_EXTEND_NOT_ALLOWED이고 한국어 문장이다", () => {
    expect(ERRORS.CONTACT_VIEW_EXTEND_NOT_ALLOWED.httpStatus).toBe(409);
    expect(ERRORS.CONTACT_VIEW_EXTEND_NOT_ALLOWED.message).toMatch(/[가-힣]/);
  });
});

describe("조치 기록 요청 (F-INC-03, 06장 3-2)", () => {
  const base = { clientRequestId: "0d5a1f64-6a6e-4b73-8d0f-3f1c2a9b7e10" };

  it("현장 대응·오탐은 종료 수단과 함께 받는다", () => {
    expect(ActionRequest.parse({ ...base, actionType: "ON_SITE", closeMethod: "VISIT", memo: "전화 통화 후 방문 중" }).closeMethod).toBe("VISIT");
    for (const closeMethod of ["SCREEN_ONLY", "PHONE", "VISIT"]) {
      expect(ActionRequest.safeParse({ ...base, actionType: "FALSE_ALARM", closeMethod }).success).toBe(true);
    }
  });

  it("현장 대응·오탐에 종료 수단이 없으면 거부한다(400)", () => {
    for (const actionType of ["ON_SITE", "FALSE_ALARM"]) {
      const result = ActionRequest.safeParse({ ...base, actionType });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(["closeMethod"]);
    }
  });

  it("119 신고는 종료 수단 없이 받고, 보내면 거부한다", () => {
    expect(ActionRequest.safeParse({ ...base, actionType: "CALL_119" }).success).toBe(true);
    expect(ActionRequest.safeParse({ ...base, actionType: "CALL_119", closeMethod: "PHONE" }).success).toBe(false);
    expect(ActionRequest.safeParse({ ...base, actionType: "CALL_119", closeMethod: "CALL_119" }).success).toBe(false);
  });

  it("낙상 체인 전환은 종료 수단 없이 받고, 보내면 거부한다 (F-INC-08)", () => {
    expect(ActionRequest.safeParse({ ...base, actionType: "ESCALATE_CHAIN" }).success).toBe(true);
    expect(ActionRequest.safeParse({ ...base, actionType: "ESCALATE_CHAIN", closeMethod: "PHONE" }).success).toBe(false);
  });

  it("담당자가 고르지 않는 종료 수단은 받지 않는다", () => {
    for (const closeMethod of ["SELF_CONFIRM", "CALL_119", "NEW_INCIDENT"]) {
      expect(ActionRequest.safeParse({ ...base, actionType: "ON_SITE", closeMethod }).success).toBe(false);
    }
  });

  it("메모는 200자까지, 요청 ID는 1~64자", () => {
    const request = { ...base, actionType: "ON_SITE", closeMethod: "VISIT" };
    expect(ActionRequest.safeParse({ ...request, memo: "가".repeat(ACTION_MEMO_MAX_LENGTH) }).success).toBe(true);
    expect(ActionRequest.safeParse({ ...request, memo: "가".repeat(ACTION_MEMO_MAX_LENGTH + 1) }).success).toBe(false);
    expect(ActionRequest.safeParse({ ...request, clientRequestId: "" }).success).toBe(false);
    expect(ActionRequest.safeParse({ ...request, clientRequestId: "x".repeat(CLIENT_REQUEST_ID_MAX_LENGTH + 1) }).success).toBe(false);
    expect(ActionRequest.safeParse({ actionType: "ON_SITE", closeMethod: "VISIT" }).success).toBe(false);
  });
});

describe("조치 기록 응답과 409 (F-INC-03)", () => {
  const response = { incidentId: randomUUID(), status: "RESOLVED", action: { id: randomUUID(), actionType: "ON_SITE", actedBy: randomUUID(), actedAt: at } };

  it("사건 ID·상태·조치(ID·종류·조치한 사람 ID·시각)를 준다", () => {
    expect(ActionResponse.parse(response)).toEqual(response);
    expect(ActionResponse.safeParse(without(response, "status")).success).toBe(false);
    expect(ActionResponse.safeParse({ ...response, action: without(response.action, "actedBy") }).success).toBe(false);
  });

  it("조치한 사람의 이름은 응답 형식에 없다(ID만)", () => {
    expect(Object.keys(ActionResponse.shape.action.shape).sort()).toEqual(["actedAt", "actedBy", "actionType", "id"]);
  });

  it("409 `INCIDENT_ALREADY_CLOSED`는 현재 상태를 `details.status`로 준다", () => {
    expect(ERRORS.INCIDENT_ALREADY_CLOSED.httpStatus).toBe(409);
    expect(IncidentAlreadyClosedDetails.parse({ status: "DISMISSED" })).toEqual({ status: "DISMISSED" });
    expect(IncidentAlreadyClosedDetails.safeParse({ status: "CLOSED" }).success).toBe(false);
    expect(ERRORS.INCIDENT_ACTION_NOT_ALLOWED.httpStatus).toBe(403);
    expect(ERRORS.VALIDATION_FAILED.httpStatus).toBe(400);
  });
});

describe("결과 분류 요청 `PUT /incidents/{incidentId}/outcome` (F-INC-04, #676)", () => {
  it("실제 낙상·기타는 사유 없이(null) 받는다", () => {
    for (const outcome of ["REAL_FALL", "OTHER"]) {
      expect(IncidentOutcomeRequest.parse({ outcome, falseAlarmReason: null })).toEqual({ outcome, falseAlarmReason: null });
    }
  });

  it("오탐은 사유를 받고, 사유가 null이어도 받는다(사유만 나중에 고치는 흐름)", () => {
    for (const falseAlarmReason of ["SIT_OR_LIE", "PICK_UP", "CAMERA_BLOCKED", "OTHER"]) {
      expect(IncidentOutcomeRequest.safeParse({ outcome: "FALSE_ALARM", falseAlarmReason }).success, falseAlarmReason).toBe(true);
    }
    expect(IncidentOutcomeRequest.safeParse({ outcome: "FALSE_ALARM", falseAlarmReason: null }).success).toBe(true);
  });

  it("오탐이 아닌데 사유가 있으면 falseAlarmReason 경로로 거부한다(400)", () => {
    for (const outcome of ["REAL_FALL", "OTHER"]) {
      const result = IncidentOutcomeRequest.safeParse({ outcome, falseAlarmReason: "PICK_UP" });
      expect(result.success, outcome).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(["falseAlarmReason"]);
    }
  });

  it("두 키는 모두 있어야 하고 없는 값은 받지 않는다", () => {
    expect(IncidentOutcomeRequest.safeParse({ outcome: "REAL_FALL" }).success).toBe(false);
    expect(IncidentOutcomeRequest.safeParse({ falseAlarmReason: null }).success).toBe(false);
    expect(IncidentOutcomeRequest.safeParse({ outcome: "UNKNOWN", falseAlarmReason: null }).success).toBe(false);
    expect(IncidentOutcomeRequest.safeParse({ outcome: "FALSE_ALARM", falseAlarmReason: "SLEEPING" }).success).toBe(false);
  });

  it("응답은 사건 상세와 같은 형식이다", () => {
    expect(IncidentOutcomeResponse).toBe(IncidentDetail);
  });

  it("끝난 사건(RESOLVED·DISMISSED)만 분류하고, 그 밖은 409 INCIDENT_NOT_CLOSED와 지금 상태다", () => {
    expect(OutcomeClassifiableStatus.options).toEqual(["RESOLVED", "DISMISSED"]);
    expect(ERRORS.INCIDENT_NOT_CLOSED.httpStatus).toBe(409);
    expect(IncidentNotClosedDetails.parse({ status: "ESCALATED_119" })).toEqual({ status: "ESCALATED_119" });
    expect(IncidentNotClosedDetails.safeParse({}).success).toBe(false);
  });
});

describe("사건 상세의 오탐 사유 `falseAlarmReason` (F-INC-04, #676)", () => {
  it("오탐 사유를 받고, 분류 전이거나 사유가 없으면 null이다", () => {
    const dismissed = { ...detail, status: "DISMISSED", outcome: "FALSE_ALARM" };
    expect(IncidentDetail.parse({ ...dismissed, falseAlarmReason: "CAMERA_BLOCKED" }).falseAlarmReason).toBe("CAMERA_BLOCKED");
    expect(IncidentDetail.parse({ ...dismissed, falseAlarmReason: null }).falseAlarmReason).toBeNull();
    expect(IncidentDetail.safeParse({ ...dismissed, falseAlarmReason: "SLEEPING" }).success).toBe(false);
  });

  it("칸이 없는 옛 서버 응답도 읽고, 값은 없음(undefined)이라 null처럼 다룬다", () => {
    const parsed = IncidentDetail.parse(detail);
    expect(parsed).not.toHaveProperty("falseAlarmReason");
    expect(parsed.falseAlarmReason ?? null).toBeNull();
  });

  it("목록 한 줄의 모양은 바꾸지 않았다(사유 칸 없음)", () => {
    expect(Object.keys(IncidentListItem.shape)).not.toContain("falseAlarmReason");
  });
});

describe("관리자 사건 모니터의 목록 쿼리 (F-ADM-02, `AD-060`)", () => {
  it("`nextPhase`로 다음 동작을 거른다", () => {
    expect(IncidentListQuery.parse({ nextPhase: "RECHECK" }).nextPhase).toBe("RECHECK");
    expect(IncidentListQuery.parse({}).nextPhase).toBeUndefined();
    expect(IncidentListQuery.safeParse({ nextPhase: "REALERT" }).success).toBe(false);
  });
});

describe("모의 119 접수 내역 (F-ESC-07, `AD-061`)", () => {
  const call = {
    id: randomUUID(),
    createdAt: at,
    incident: { id: randomUUID(), displayNo: "FALL-20261208-0003", type: "FALL", status: "ESCALATED_119", isTest: false, detectedAt: at },
    recipient: { id: randomUUID(), name: "가상대상자01" },
    trigger: "NO_RESPONSE",
    result: "ACCEPTED",
    failReason: null,
    sentAt: at,
    acceptedAt: at,
    acceptNo: "1234567890",
    retryCount: 0,
    recoveryNotifiedAt: null,
  };
  // 시험용 가짜 값. 실제 사람·주소가 아닙니다.
  const report = { name: "가상대상자01", address: { region: "가상동", detail: "가상로 1, 101호" }, age: 84, gender: "여", detectedAt: at, situation: "낙상 감지, 무응답" };

  it("쿼리는 커서 방식이고 `incidentId`로 한 사건만 고를 수 있다", () => {
    expect(EmergencyCallListQuery.parse({})).toEqual({ limit: 20 });
    const incidentId = randomUUID();
    expect(EmergencyCallListQuery.parse({ incidentId, limit: "50" })).toEqual({ incidentId, limit: 50 });
    expect(EmergencyCallListQuery.safeParse({ incidentId: "abc" }).success).toBe(false);
    expect(EmergencyCallListQuery.safeParse({ limit: "101" }).success).toBe(false);
  });

  it("한 줄에 사유·접수 결과·정상 회복 알림 시각이 있고 신고 내용 칸은 없다", () => {
    expect(EmergencyCallListItem.parse(call)).toEqual(call);
    expect(Object.keys(EmergencyCallListItem.shape).sort()).toEqual(
      ["acceptNo", "acceptedAt", "createdAt", "failReason", "id", "incident", "recipient", "recoveryNotifiedAt", "result", "retryCount", "sentAt", "trigger"].sort(),
    );
    expect(Object.keys(EmergencyCallListItem.shape.recipient.shape).sort()).toEqual(["id", "name"]);
    expect(EmergencyCallListItem.parse({ ...call, recoveryNotifiedAt: at }).recoveryNotifiedAt).toBe(at);
  });

  it("사유는 다섯 가지, 접수 결과는 세 가지만 받는다", () => {
    for (const trigger of ["NO_RESPONSE", "PUSH_FAILED", "MANUAL", "HELP_REQUEST", "UNOBSERVED"]) {
      expect(EmergencyCallListItem.safeParse({ ...call, trigger }).success).toBe(true);
    }
    expect(EmergencyCallListItem.safeParse({ ...call, trigger: "OTHER" }).success).toBe(false);
    expect(EmergencyCallResult.options).toEqual(["PENDING", "ACCEPTED", "FAILED"]);
    expect(EmergencyCallListItem.safeParse({ ...call, result: "SENT" }).success).toBe(false);
  });

  it("한 건 조회에만 신고 내용(이름·주소·나이·성별·감지 시각·상황)이 있다", () => {
    expect(EmergencyCallDetail.parse({ ...call, report, isReportUnavailable: false }).report).toEqual(report);
    expect(Object.keys(EmergencyCallDetail.shape.report.unwrap().shape).sort()).toEqual(["address", "age", "detectedAt", "gender", "name", "situation"]);
    expect(EmergencyCallDetail.safeParse(call).success).toBe(false);
  });

  it("신고 내용을 풀지 못했으면 `report`가 `null`이다. 주소를 못 풀고 신고한 기록은 `address.detail`이 `null`이다", () => {
    expect(EmergencyCallDetail.parse({ ...call, report: null, isReportUnavailable: true }).report).toBeNull();
    expect(EmergencyCallDetail.parse({ ...call, report: { ...report, address: { region: "가상동", detail: null } }, isReportUnavailable: false }).report?.address.detail).toBeNull();
  });
});

describe("보호자용 사건 상세 (GD-020)", () => {
  const detail = {
    id: randomUUID(),
    type: "FALL",
    status: "ESCALATED_119",
    isTest: false,
    detectedAt: "2026-12-16T14:32:00+09:00",
    recipient: { id: randomUUID(), name: "김말순" },
    staff: { isNotified: true, isAcknowledged: false, action: null },
    isNoResponse: true,
    emergencyCall: { result: "ACCEPTED" },
    isClosed: false,
    isFalseAlarm: false,
  };

  it("대응 현황, 무응답, 119 접수 결과를 담는다", () => {
    expect(GuardianIncidentDetail.parse(detail)).toEqual(detail);
  });

  it("담당자 조치에 상위 담당자 전환 같은 값은 받지 않는다", () => {
    const action = { actionType: "ESCALATE_CHAIN", actedAt: detail.detectedAt };
    expect(GuardianIncidentDetail.safeParse({ ...detail, staff: { ...detail.staff, action } }).success).toBe(false);
  });
});

describe("타임라인 메모 (F-INC-06, #178)", () => {
  it("글은 앞뒤 공백을 빼고 1~500자, 시각은 선택이다", () => {
    expect(TimelineNoteCreateRequest.parse({ text: "  전화, 미수신 " })).toEqual({ text: "전화, 미수신" });
    expect(TimelineNoteCreateRequest.safeParse({ text: "전화", notedAt: "2026-12-08T14:35:00+09:00" }).success).toBe(true);
    expect(TimelineNoteCreateRequest.safeParse({ text: "   " }).success).toBe(false);
    expect(TimelineNoteCreateRequest.safeParse({ text: "가".repeat(TIMELINE_NOTE_TEXT_MAX + 1) }).success).toBe(false);
    expect(TimelineNoteCreateRequest.safeParse({ text: "전화", notedAt: "14:35" }).success).toBe(false);
    expect(TimelineNoteCreateRequest.safeParse({ text: "전화", source: "AUTO" }).success).toBe(false);
  });

  it("응답은 출처가 [입력]인 NOTE 줄이다", () => {
    const entry = { at: "2026-12-08T14:35:00+09:00", kind: "NOTE", source: "INPUT", detail: { text: "전화, 미수신" } };
    expect(TimelineNoteCreateResponse.safeParse(entry).success).toBe(true);
    expect(TimelineNoteCreateResponse.safeParse({ ...entry, source: "AUTO" }).success).toBe(false);
    expect(TimelineNoteCreateResponse.safeParse({ ...entry, kind: "ACTION" }).success).toBe(false);
  });
});
