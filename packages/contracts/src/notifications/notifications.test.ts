import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HEADERS } from "../common.js";
import { ERRORS } from "../errors/index.js";
import { DlqResult, EmergencyBandResponse, FailedNotificationListItem, FailedNotificationListQuery, NotificationContentResponse, NotificationEventRequest, NotificationEventResponse, NotificationInboxItem, NotificationInboxQuery } from "./index.js";

const at = "2026-12-08T14:32:44+09:00";

describe("도착·열람 보고 요청 (F-NTF-03, 06장 3-3)", () => {
  it("`DELIVERED`는 `ackToken`을 싣고 보낼 수 있다", () => {
    const parsed = NotificationEventRequest.parse({ status: "DELIVERED", occurredAt: at, ackToken: "k3-test-token" });
    expect(parsed.ackToken).toBe("k3-test-token");
  });

  it("로그인 토큰으로 보낼 때는 `ackToken`을 생략한다", () => {
    expect(NotificationEventRequest.parse({ status: "READ", occurredAt: at })).toEqual({ status: "READ", occurredAt: at });
  });

  it("`DELIVERED`·`READ`만 받는다 (`ACTED`는 조치 API가 기록한다)", () => {
    for (const status of ["ACTED", "SENT", "QUEUED", "FAILED", ""]) {
      expect(NotificationEventRequest.safeParse({ status, occurredAt: at }).success).toBe(false);
    }
  });

  it("시각은 오프셋이 붙은 ISO 8601이어야 하고, 빈 `ackToken`은 받지 않는다", () => {
    expect(NotificationEventRequest.safeParse({ status: "READ", occurredAt: "2026-12-08 14:32:44" }).success).toBe(false);
    expect(NotificationEventRequest.safeParse({ status: "DELIVERED", occurredAt: at, ackToken: "" }).success).toBe(false);
    expect(NotificationEventRequest.safeParse({ status: "DELIVERED" }).success).toBe(false);
  });
});

describe("도착·열람 보고 응답", () => {
  const incidentId = randomUUID();

  it("사건 진행 여부를 `incident.isActive`로 준다", () => {
    const data = { notificationId: randomUUID(), status: "DELIVERED", incident: { id: incidentId, isActive: true } };
    expect(NotificationEventResponse.parse(data)).toEqual(data);
    expect(NotificationEventResponse.parse({ ...data, incident: { id: incidentId, isActive: false } }).incident?.isActive).toBe(false);
  });

  it("사건에 딸리지 않은 알림은 `incident`가 `null`이다", () => {
    expect(NotificationEventResponse.parse({ notificationId: randomUUID(), status: "READ", incident: null }).incident).toBeNull();
  });

  it("`incident`가 없거나 `isActive`가 불리언이 아니면 거부한다", () => {
    expect(NotificationEventResponse.safeParse({ notificationId: randomUUID(), status: "READ" }).success).toBe(false);
    expect(NotificationEventResponse.safeParse({ notificationId: randomUUID(), status: "READ", incident: { id: incidentId, isActive: "true" } }).success).toBe(false);
  });
});

describe("로그인 전 긴급 띠 응답 (F-AUTH-04)", () => {
  it("가린 이름과 사건 시각만 담는다", () => {
    const parsed = EmergencyBandResponse.parse({ maskedName: "김○순", detectedAt: at, recipientId: randomUUID(), address: "가상로 1" });
    expect(Object.keys(parsed).sort()).toEqual(["detectedAt", "maskedName"]);
  });

  it("이름이 비었거나 시각 형식이 틀리면 거부한다", () => {
    expect(EmergencyBandResponse.safeParse({ maskedName: "", detectedAt: at }).success).toBe(false);
    expect(EmergencyBandResponse.safeParse({ maskedName: "김○순", detectedAt: "방금" }).success).toBe(false);
  });
});

describe("`ackToken` 헤더와 오류 코드", () => {
  it("긴급 띠 조회의 `ackToken`은 요청 헤더 `X-Ack-Token`에 싣는다 (G-56)", () => {
    expect(HEADERS.ACK_TOKEN).toBe("X-Ack-Token");
  });

  it("끝난 사건의 긴급 띠 조회는 409 `INCIDENT_ALREADY_CLOSED`다", () => {
    expect(ERRORS.INCIDENT_ALREADY_CLOSED.httpStatus).toBe(409);
  });

  it("`ackToken`이 맞지 않으면 기존 401 `AUTH_TOKEN_INVALID`를 쓴다 (새 오류 코드를 만들지 않는다)", () => {
    expect(ERRORS.AUTH_TOKEN_INVALID.httpStatus).toBe(401);
  });
});

describe("관리자 발송 실패 이력 (F-ADM-02, `AD-062`)", () => {
  const item = {
    id: randomUUID(),
    failedAt: at,
    type: "INCIDENT_STEP",
    channel: "EMERGENCY",
    incident: { id: randomUUID(), displayNo: "FALL-20261208-0003", isTest: false },
    step: 1,
    receiver: { id: randomUUID(), name: "가상담당자01", role: "CARE_WORKER" },
    failReason: "UNREGISTERED",
    retryCount: 3,
    dlqResult: "ADVANCED",
  };

  it("쿼리는 `status=FAILED`가 있어야 하고 커서 방식이다", () => {
    expect(FailedNotificationListQuery.parse({ status: "FAILED" })).toEqual({ status: "FAILED", limit: 20 });
    expect(FailedNotificationListQuery.safeParse({}).success).toBe(false);
    expect(FailedNotificationListQuery.safeParse({ status: "SENT" }).success).toBe(false);
    expect(FailedNotificationListQuery.safeParse({ status: "FAILED", limit: "101" }).success).toBe(false);
  });

  it("한 줄에 시각·사건·단계·수신자·실패 사유·재시도 횟수·DLQ 처리 결과가 있다", () => {
    expect(FailedNotificationListItem.parse(item)).toEqual(item);
    expect(Object.keys(FailedNotificationListItem.shape).sort()).toEqual(
      ["channel", "dlqResult", "failReason", "failedAt", "id", "incident", "receiver", "retryCount", "step", "type"].sort(),
    );
  });

  it("알림 제목·본문·전화번호·토큰 칸은 형식에 없고, 수신자는 이름과 역할만이다", () => {
    const keys = Object.keys(FailedNotificationListItem.shape);
    for (const forbidden of ["title", "body", "phone", "ackToken", "ackTokenHash", "pushToken"]) expect(keys).not.toContain(forbidden);
    expect(Object.keys(FailedNotificationListItem.shape.receiver.unwrap().shape).sort()).toEqual(["id", "name", "role"]);
  });

  it("사건에 딸리지 않은 알림·대상자 폰 알림·DLQ 처리 전은 `null`이다", () => {
    const parsed = FailedNotificationListItem.parse({ ...item, incident: null, step: null, receiver: null, failReason: null, dlqResult: null });
    expect(parsed.incident).toBeNull();
    expect(parsed.dlqResult).toBeNull();
  });

  it("DLQ 처리 결과는 세 가지다 (07장 4-5, 부록 B 177번)", () => {
    expect(DlqResult.options).toEqual(["ADVANCED", "ALREADY_ADVANCED", "STALE_HELD"]);
    expect(FailedNotificationListItem.safeParse({ ...item, dlqResult: "RETRIED" }).success).toBe(false);
  });
});

describe("알림 문구 조회 응답", () => {
  it("대상이 없는 칸은 null이다", () => {
    const content = {
      notificationId: randomUUID(),
      type: "INCIDENT_GUARDIAN",
      channel: "EMERGENCY",
      step: null,
      incidentId: randomUUID(),
      reportId: null,
      visitLogId: null,
      recipientId: null,
      title: "제목",
      body: "본문",
      createdAt: at,
    };
    expect(NotificationContentResponse.parse(content)).toEqual(content);
  });
});

describe("내 알림함 `GET /notifications` (F-NTF-04, `CM-050`, 이슈 #180)", () => {
  const inboxItem = {
    id: randomUUID(),
    type: "INCIDENT_STEP",
    channel: "EMERGENCY",
    step: 1,
    incidentId: randomUUID(),
    reportId: null,
    visitLogId: null,
    recipientId: null,
    title: "긴급 알림",
    body: "낙상이 감지되었습니다",
    createdAt: at,
    isRead: false,
  };

  it("쿼리는 비어 있으면 `limit` 20이 된다", () => {
    expect(NotificationInboxQuery.parse({})).toEqual({ limit: 20 });
  });

  it("`channel`은 `EMERGENCY`·`GENERAL`만 받는다", () => {
    expect(NotificationInboxQuery.parse({ channel: "EMERGENCY" }).channel).toBe("EMERGENCY");
    expect(NotificationInboxQuery.parse({ channel: "GENERAL" }).channel).toBe("GENERAL");
    for (const channel of ["", "URGENT", "emergency"]) {
      expect(NotificationInboxQuery.safeParse({ channel }).success).toBe(false);
    }
  });

  it("`limit`은 1~100이고 `status` 같은 모르는 키는 버려진다(서버 라우터가 `status` 유무로 형식을 고른다)", () => {
    expect(NotificationInboxQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(NotificationInboxQuery.parse({ status: "FAILED" })).toEqual({ limit: 20 });
  });

  it("한 줄은 `isRead`가 빠지면 받지 않는다", () => {
    expect(NotificationInboxItem.parse(inboxItem)).toEqual(inboxItem);
    const withoutIsRead: Record<string, unknown> = { ...inboxItem };
    delete withoutIsRead.isRead;
    expect(NotificationInboxItem.safeParse(withoutIsRead).success).toBe(false);
  });

  it("눌렀을 때 열 대상 ID 네 개와 `step`은 `null`을 받는다", () => {
    const parsed = NotificationInboxItem.parse({ ...inboxItem, step: null, incidentId: null, reportId: null, visitLogId: null, recipientId: null });
    expect([parsed.step, parsed.incidentId, parsed.reportId, parsed.visitLogId, parsed.recipientId]).toEqual([null, null, null, null, null]);
    expect(NotificationInboxItem.safeParse({ ...inboxItem, incidentId: undefined }).success).toBe(false);
  });

  it("전화번호·토큰·수신자 칸은 형식에 없다", () => {
    const keys = Object.keys(NotificationInboxItem.shape);
    for (const forbidden of ["phone", "ackToken", "ackTokenHash", "pushToken", "receiver"]) expect(keys).not.toContain(forbidden);
  });
});
