import { EmergencyCallTrigger, NotificationType } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import {
  ESCALATED_119_BODY,
  INCIDENT_NOTIFICATION_TEMPLATES,
  INCIDENT_NOTIFICATION_TYPES,
  renderIncidentNotification,
  type IncidentNotificationContext,
  type IncidentNotificationTemplate,
} from "./notification-templates.js";

// 고정 템플릿 (명세 03 F-ESC-01 표 13종 + 표에 문구가 없던 119 보류·누움 확인 + 도움 요청 보호자 문구 + 재확인 위험 지속(#343)). LLM을 쓰지 않으므로 같은 입력은 같은 문구입니다.

const config = loadConfig();
const NAME = "김가명";
const at = new Date("2026-12-08T05:32:00.000Z"); // 한국 시간 14:32
const full: IncidentNotificationContext = {
  recipientName: NAME,
  cameraLabel: "안방",
  at,
  placeLabel: "거실",
  lyingMinutes: 12,
  unobservedActionSec: config.alert.unobserved_action_sec,
  holdWaitMin: config.alert.call_hold_wait_min,
  closerName: "박가명",
  closeMethod: "VISIT",
};
const keys = Object.keys(INCIDENT_NOTIFICATION_TEMPLATES) as IncidentNotificationTemplate[];

describe("알림 고정 템플릿", () => {
  it("명세 표의 13종과 119 보류·누움 확인·보호자 도움 요청·재확인 위험 지속·출동 확인 끝 사람 안 보임·사건 종료까지 19가지가 있다", () => {
    expect(keys.sort()).toEqual(
      [
        "CALL_FAILED",
        "CLOSE_CHECK",
        "DANGER_NOT_ELIGIBLE",
        "DISPATCH_CHECK",
        "DISPATCH_UNSEEN",
        "ESCALATED_119",
        "GUARDIAN_FALL",
        "GUARDIAN_HELP_REQUEST",
        "GUARDIAN_NO_RESPONSE",
        "HOLD_119",
        "INCIDENT_CLOSED",
        "LATE_RECORD",
        "LYING_CHECK",
        "RECOVERED",
        "SELF_CHECK",
        "STEP_FALL",
        "STEP_HELP_REQUEST",
        "STEP_SECOND",
        "UNOBSERVED",
      ].sort(),
    );
  });

  it("문구마다 명세 표와 같은 제목과 본문이 나온다", () => {
    const text = (template: IncidentNotificationTemplate) => renderIncidentNotification(template, full);
    expect(text("STEP_FALL")).toEqual({ title: `[낙상 의심] ${NAME} 님`, body: "안방 · 14:32 감지. 지금 확인해 주세요." });
    expect(text("STEP_HELP_REQUEST")).toEqual({ title: `[도움 요청] ${NAME} 님`, body: "14:32에 도움을 요청해 119에 신고합니다. 상황을 확인해 주세요." });
    expect(text("GUARDIAN_FALL")).toEqual({
      title: `[확인 필요] ${NAME} 님`,
      body: "14:32에 낙상이 의심됩니다. 담당자에게 알렸습니다. 응급 시 직접 119에 신고하세요.",
    });
    expect(text("STEP_SECOND")).toEqual({ title: `[낙상 의심·2차] ${NAME} 님`, body: "1차 담당자가 조치하지 않았습니다. 지금 확인해 주세요." });
    expect(text("UNOBSERVED")).toEqual({
      title: `[상태 확인 불가] ${NAME} 님`,
      body: "낙상 뒤 카메라에 모습이 잡히지 않습니다. 1분 안에 조치가 없으면 119에 신고합니다.",
    });
    expect(text("RECOVERED")).toEqual({ title: `[움직임 확인] ${NAME} 님`, body: "정상 움직임이 확인되었습니다. 확인하고 끝내 주세요." });
    expect(text("LATE_RECORD")).toEqual({
      title: `[늦게 도착한 낙상 기록] ${NAME} 님`,
      body: "14:32의 낙상 기록이 늦게 도착했습니다. 지금 상태를 확인하고 있습니다.",
    });
    expect(text("GUARDIAN_NO_RESPONSE")).toEqual({ title: `[확인 필요] ${NAME} 님`, body: "담당자가 응답하지 않습니다. 직접 확인하거나 119에 신고해 주세요." });
    expect(text("ESCALATED_119")).toEqual({ title: `[119 신고됨(모의)] ${NAME} 님`, body: "담당자 응답이 없어 119에 자동 신고했습니다." });
    expect(text("CALL_FAILED")).toEqual({ title: `[119 접수 안 됨] ${NAME} 님`, body: "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요." });
    expect(text("CLOSE_CHECK")).toEqual({ title: `[다시 확인 필요] ${NAME} 님`, body: "오탐으로 닫힌 뒤에도 일어나지 않았습니다. 확인해 주세요." });
    expect(text("DISPATCH_CHECK")).toEqual({ title: `[도착 확인] ${NAME} 님`, body: "도착하셨나요?" });
    expect(text("SELF_CHECK")).toEqual({ title: "넘어지셨나요?", body: '괜찮으시면 "괜찮아요"를 눌러 주세요.' });
  });

  it("119 신고됨 본문은 접수 사유 5개마다 명세 표대로 나오고, 사유가 없으면 무응답 문구다 (#1095)", () => {
    const expected = {
      NO_RESPONSE: "담당자 응답이 없어 119에 자동 신고했습니다.",
      PUSH_FAILED: "알림이 담당자에게 닿지 않아 119에 자동 신고했습니다.",
      HELP_REQUEST: "대상자가 도움 요청 버튼을 눌러 119에 신고했습니다.",
      UNOBSERVED: "대상자 상태를 볼 수 없어 119에 자동 신고했습니다.",
      MANUAL: "담당자가 119에 신고했습니다.",
    } as const;
    expect(Object.keys(ESCALATED_119_BODY).sort()).toEqual([...EmergencyCallTrigger.options].sort());
    for (const trigger of EmergencyCallTrigger.options) {
      expect(renderIncidentNotification("ESCALATED_119", { ...full, callTrigger: trigger })).toEqual({
        title: `[119 신고됨(모의)] ${NAME} 님`,
        body: expected[trigger],
      });
    }
    expect(renderIncidentNotification("ESCALATED_119", { recipientName: NAME }).body).toBe(expected.NO_RESPONSE);
  });

  it("도움 요청 사건의 보호자 문구는 낙상이 아니라 도움 요청 버튼을 말한다", () => {
    const { body } = renderIncidentNotification("GUARDIAN_HELP_REQUEST", full);
    expect(body).toContain("도움 요청 버튼을 눌렀습니다. 119에 신고합니다");
    expect(body).not.toContain("낙상");
  });

  it("명세 표에 문구가 없던 둘은 풀스택 결정 2026-12-05의 문구를 쓰고, 숫자는 설정에서 읽은 값이다", () => {
    expect(renderIncidentNotification("HOLD_119", full)).toEqual({
      title: `[119 신고 보류] ${NAME} 님`,
      body: `자동 신고를 보류했습니다. ${config.alert.call_hold_wait_min}분 안에 조치가 없으면 다시 확인한 뒤 119에 신고합니다. 지금 확인해 주세요.`,
    });
    expect(renderIncidentNotification("HOLD_119", { ...full, holdWaitMin: 7 }).body).toContain("7분 안에");
    expect(renderIncidentNotification("LYING_CHECK", full).body).toBe("거실에서 12분째 누워 계십니다. 확인해 주세요");
    expect(renderIncidentNotification("UNOBSERVED", { ...full, unobservedActionSec: 90 }).body).toContain("90초 안에");
  });

  it("재확인 위험 지속(자동 신고 조건 아님)은 성명·주소·점수 없는 고정 문구이고, 119 보류 문구와 다르며 종류는 INCIDENT_STEP이다 (#343)", () => {
    const text = renderIncidentNotification("DANGER_NOT_ELIGIBLE", full);
    expect(text).toEqual({
      title: "[위험 지속] 확인 필요",
      body: "다시 확인했지만 위험한 상태가 이어집니다. 자동 신고 조건이 아니어서 119에 신고하지 않았습니다. 지금 확인하고, 필요하면 직접 119에 신고해 주세요.",
    });
    // 대상자 값이 없어도 같은 문구가 나옵니다(넣을 자리가 없음).
    expect(renderIncidentNotification("DANGER_NOT_ELIGIBLE", { recipientName: "" })).toEqual(text);
    expect(`${text.title} ${text.body}`).not.toContain(NAME);
    expect(`${text.title} ${text.body}`.replaceAll("119", "")).not.toMatch(/\d/); // 119 밖에는 점수·시간 같은 숫자가 없음
    expect(text.body).not.toContain("보류");
    expect(INCIDENT_NOTIFICATION_TYPES.DANGER_NOT_ELIGIBLE).toBe("INCIDENT_STEP");
  });

  it("필요한 값이 빠지면 빈 칸이 나가지 않고 던진다", () => {
    expect(() => renderIncidentNotification("STEP_FALL", { recipientName: NAME })).toThrow("cameraLabel");
    expect(() => renderIncidentNotification("HOLD_119", { recipientName: NAME })).toThrow("holdWaitMin");
    expect(() => renderIncidentNotification("LYING_CHECK", { recipientName: NAME, placeLabel: "거실" })).toThrow("lyingMinutes");
    expect(() => renderIncidentNotification("GUARDIAN_FALL", { recipientName: NAME })).toThrow("at");
    expect(() => renderIncidentNotification("INCIDENT_CLOSED", { recipientName: NAME, closeMethod: "VISIT" })).toThrow("closerName");
    expect(() => renderIncidentNotification("INCIDENT_CLOSED", { recipientName: NAME, closerName: "박가명" })).toThrow("closeMethod");
  });

  it("사건 종료(#134)는 일반 채널 알림의 앱 안 문구로, 명세 F-INC-07 4번의 문장에 끝낸 사람과 수단을 넣는다", () => {
    expect(renderIncidentNotification("INCIDENT_CLOSED", full)).toEqual({
      title: `[사건 종료] ${NAME} 님`,
      body: `${NAME} 님 사건이 종료되었습니다. 끝낸 사람: 박가명, 수단: 방문`,
    });
    expect(renderIncidentNotification("INCIDENT_CLOSED", { ...full, closeMethod: "PHONE" }).body).toContain("수단: 전화");
    expect(renderIncidentNotification("INCIDENT_CLOSED", { ...full, closeMethod: "CALL_119" }).body).toContain("수단: 119 신고");
    expect(INCIDENT_NOTIFICATION_TYPES.INCIDENT_CLOSED).toBe("INCIDENT_CLOSED");
  });

  it("어떤 문구에도 채우지 않은 자리표시({…})나 건강정보가 없고, 이름은 제목과 본문 어디에도 성명 밖의 형태로 새지 않는다", () => {
    for (const key of keys) {
      const { title, body } = renderIncidentNotification(key, full);
      expect(`${title} ${body}`).not.toMatch(/[{}]|undefined|null/);
      expect(`${title} ${body}`).not.toMatch(/혈압|당뇨|질환|투약|약 |병원|진단|주소/);
      if (key !== "INCIDENT_CLOSED") {
        // 성명은 제목에만 있다. 사건 종료는 명세 문장("○○ 님 사건이 종료되었습니다")에 성명이 있고, 푸시에는 싣지 않는 앱 안 문구입니다.
        expect(body).not.toContain(NAME);
      }
    }
  });

  it("문구마다 알림 종류가 정해져 있고, 모두 contracts의 NotificationType이다", () => {
    expect(Object.keys(INCIDENT_NOTIFICATION_TYPES).sort()).toEqual([...keys].sort());
    for (const type of Object.values(INCIDENT_NOTIFICATION_TYPES)) {
      expect(NotificationType.options).toContain(type);
    }
    expect(INCIDENT_NOTIFICATION_TYPES.GUARDIAN_NO_RESPONSE).toBe("INCIDENT_NO_RESPONSE");
  });
});
