import type { NotificationType, Role } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../../routes.js";
import { isIncidentNotification, targetOf } from "./destination.js";

const ID = "00000000-0000-4000-8000-0000000000aa";
const INCIDENT = "00000000-0000-4000-8000-0000000000b1";
const REPORT = "00000000-0000-4000-8000-0000000000b2";
const VISIT = "00000000-0000-4000-8000-0000000000b3";
const RECIPIENT = "00000000-0000-4000-8000-0000000000b4";

const item = (type: NotificationType, ids: Partial<{ incidentId: string; reportId: string; visitLogId: string; recipientId: string }> = {}) => ({
  id: ID,
  type,
  incidentId: ids.incidentId ?? null,
  reportId: ids.reportId ?? null,
  visitLogId: ids.visitLogId ?? null,
  recipientId: ids.recipientId ?? null,
});

describe("알림 종류별 도착 화면 (명세 05장 12)", () => {
  it.each<[NotificationType, Role, string]>([
    ["INCIDENT_STEP", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_UNOBSERVED", "SOCIAL_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_LATE_RECORD", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_NOT_RESUMED", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_CLOSE_CHECK", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_CLOSED", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_ESCALATED_119", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["EMERGENCY_CALL_FAILED", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["DISPATCH_CHECK", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["CONTACT_VIEW_ENDING", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["LYING_CHECK", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_RECOVERED", "CARE_WORKER", ROUTES.incident(INCIDENT)],
    ["INCIDENT_GUARDIAN", "GUARDIAN", ROUTES.guardianIncident(INCIDENT)],
    ["INCIDENT_NO_RESPONSE", "GUARDIAN", ROUTES.guardianIncident(INCIDENT)],
    ["INCIDENT_ESCALATED_119", "GUARDIAN", ROUTES.guardianIncident(INCIDENT)],
    ["INCIDENT_CLOSED", "GUARDIAN", ROUTES.guardianIncident(INCIDENT)],
    ["INCIDENT_RECOVERED", "GUARDIAN", ROUTES.guardianIncident(INCIDENT)],
  ])("%s (%s)는 사건 화면으로 가고 알림 ID를 실어 보낸다", (type, role, path) => {
    // 닫은 뒤 확인·도착 확인은 알림 종류도 함께 싣습니다(아래 이슈 1072 시험).
    expect(targetOf(item(type, { incidentId: INCIDENT }), role)).toMatchObject({ path, notificationId: ID });
    expect(isIncidentNotification(item(type, { incidentId: INCIDENT }))).toBe(true);
  });

  it.each<[NotificationType, Role, Parameters<typeof item>[1], string]>([
    ["REPORT_PENDING", "SOCIAL_WORKER", { reportId: REPORT }, ROUTES.socialWorkerReport(REPORT)],
    ["REPORT_PENDING", "SOCIAL_WORKER", {}, ROUTES.socialWorkerReports],
    ["REPORT_REJECTED", "CARE_WORKER", { reportId: REPORT }, ROUTES.supplement(REPORT)],
    ["REPORT_REJECTED", "CARE_WORKER", {}, ROUTES.supplements],
    ["REPORT_DELIVERED", "GUARDIAN", { reportId: REPORT }, ROUTES.guardianReportView(REPORT)],
    ["REPORT_DELIVERED", "GUARDIAN", {}, ROUTES.guardianReports],
    ["VISIT_FLAG", "SOCIAL_WORKER", { visitLogId: VISIT }, ROUTES.visitLog(VISIT)],
    ["VISIT_LOG_CHANGED", "SOCIAL_WORKER", { visitLogId: VISIT }, ROUTES.visitLog(VISIT)],
    ["DEVICE_OFFLINE", "CARE_WORKER", { recipientId: RECIPIENT }, `${ROUTES.recipient(RECIPIENT)}?tab=devices`],
    ["ASSIGNMENT_CHANGED", "CARE_WORKER", { recipientId: RECIPIENT }, ROUTES.recipient(RECIPIENT)],
    ["RECIPIENT_ACTIVATED", "CARE_WORKER", { recipientId: RECIPIENT }, ROUTES.recipient(RECIPIENT)],
    ["RECIPIENT_ACTIVATED", "SOCIAL_WORKER", {}, ROUTES.socialWorkerHome],
    ["DOCUMENT_EXTRACTED", "CARE_WORKER", {}, ROUTES.extractions],
    ["ACCOUNT_APPROVED", "CARE_WORKER", {}, ROUTES.permissions],
    ["SESSION_EXPIRING", "SOCIAL_WORKER", {}, ROUTES.socialWorkerHome],
    ["HELP_REQUEST_LIMITED", "CARE_WORKER", {}, ROUTES.careWorkerHome],
  ])("%s (%s, %o)는 %s로 가고 알림 ID를 싣지 않는다", (type, role, ids, path) => {
    expect(targetOf(item(type, ids), role)).toEqual({ path });
    expect(isIncidentNotification(item(type, ids))).toBe(false);
  });

  it("대상 ID가 없는 옛 알림은 역할별 홈으로 간다", () => {
    expect(targetOf(item("VISIT_FLAG"), "SOCIAL_WORKER")).toEqual({ path: ROUTES.socialWorkerHome });
    expect(targetOf(item("DEVICE_OFFLINE"), "CARE_WORKER")).toEqual({ path: ROUTES.careWorkerHome });
    expect(targetOf(item("INCIDENT_STEP"), "CARE_WORKER")).toEqual({ path: ROUTES.careWorkerHome });
    expect(targetOf(item("INCIDENT_GUARDIAN"), "GUARDIAN")).toEqual({ path: ROUTES.guardianHome });
  });
});

describe("확인 알림의 알림 종류 (이슈 1072)", () => {
  it("닫은 뒤 확인·도착 확인 알림은 알림 종류도 실어 사건 화면이 답 버튼을 열게 한다", () => {
    expect(targetOf(item("DISPATCH_CHECK", { incidentId: INCIDENT }), "CARE_WORKER")).toEqual({ path: ROUTES.incident(INCIDENT), notificationId: ID, notificationType: "DISPATCH_CHECK" });
    expect(targetOf(item("INCIDENT_CLOSE_CHECK", { incidentId: INCIDENT }), "SOCIAL_WORKER").notificationType).toBe("INCIDENT_CLOSE_CHECK");
    expect(targetOf(item("INCIDENT_STEP", { incidentId: INCIDENT }), "CARE_WORKER").notificationType).toBeUndefined();
  });
});
