// 알림을 눌렀을 때 여는 화면 (명세 05장 12 "알림 종류별 도착 화면", 03 F-NTF-04, 이슈 #180).
// 화면을 연 뒤 대상이 끝났거나 볼 권한이 없어졌으면 그 화면이 05장 11의 공통 상태를 보여 줍니다. 여기서는 길만 정합니다.
import type { NotificationInboxItem, Role } from "@ai-care/contracts";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";

export interface NotificationTarget {
  /** 열 화면 경로 */
  path: string;
  /** 사건 화면으로 가면 푸시를 눌렀을 때와 같이 알림 ID를 실어 보냅니다(`ST-020`이 그 알림으로 열람 보고, G-57). 알림함이 따로 `READ`를 보고하지 않습니다. */
  notificationId?: string;
  /** 닫은 뒤 확인·도착 확인 알림이면 알림 종류도 실어, 사건 화면이 답하는 버튼을 열게 합니다(푸시를 눌렀을 때와 같음, 이슈 1072). */
  notificationType?: "INCIDENT_CLOSE_CHECK" | "DISPATCH_CHECK";
}

type Item = Pick<NotificationInboxItem, "id" | "type" | "incidentId" | "reportId" | "visitLogId" | "recipientId">;

/** 사건 알림의 열람은 사건 화면 진입 기준입니다(#126·#127). 알림함은 그 보고를 대신하지 않습니다. */
export function isIncidentNotification(item: Pick<NotificationInboxItem, "incidentId">): boolean {
  return item.incidentId !== null;
}

/**
 * 알림 한 건의 도착 화면. 열 대상 ID가 없으면(옛 알림 등) 그 종류의 목록이나 역할별 홈으로 갑니다.
 * 대상자 폰으로 가는 알림(`SELF_CHECK`)은 담당자·보호자 앱에 오지 않으므로 홈으로 보냅니다.
 */
export function targetOf(item: Item, role: Role): NotificationTarget {
  const home = homeFor(role) ?? ROUTES.start;
  const incident = (guardianPath: string, staffPath: string): NotificationTarget =>
    item.incidentId === null
      ? { path: home }
      : {
          path: role === "GUARDIAN" ? guardianPath : staffPath,
          notificationId: item.id,
          ...(item.type === "INCIDENT_CLOSE_CHECK" || item.type === "DISPATCH_CHECK" ? { notificationType: item.type } : {}),
        };
  const guardianIncidentPath = item.incidentId === null ? home : ROUTES.guardianIncident(item.incidentId);
  const staffIncidentPath = item.incidentId === null ? home : ROUTES.incident(item.incidentId);

  switch (item.type) {
    // 사건 알림: 담당자는 `ST-020`(또는 닫은 뒤 `ST-031`, 서버가 정한 view로 같은 경로), 보호자는 `GD-020`
    case "INCIDENT_STEP":
    case "INCIDENT_GUARDIAN":
    case "INCIDENT_UNOBSERVED":
    case "INCIDENT_RECOVERED":
    case "INCIDENT_NO_RESPONSE":
    case "INCIDENT_LATE_RECORD":
    case "INCIDENT_NOT_RESUMED":
    case "INCIDENT_CLOSE_CHECK":
    case "INCIDENT_ESCALATED_119":
    case "EMERGENCY_CALL_FAILED":
    case "INCIDENT_CLOSED":
    case "DISPATCH_CHECK":
    case "CONTACT_VIEW_ENDING":
    case "LYING_CHECK":
      return incident(guardianIncidentPath, staffIncidentPath);
    case "REPORT_PENDING":
      // 알림에 보고서 ID가 있으면 보고서 화면, 없으면 목록(`SW-020`). `SW-030`과 `SW-031`은 같은 경로이고 보고서 종류·상태로 화면이 정해집니다.
      return { path: item.reportId !== null ? ROUTES.socialWorkerReport(item.reportId) : ROUTES.socialWorkerReports };
    case "REPORT_REJECTED":
      return { path: item.reportId !== null ? ROUTES.supplement(item.reportId) : ROUTES.supplements };
    case "REPORT_DELIVERED":
      return { path: item.reportId !== null ? ROUTES.guardianReportView(item.reportId) : ROUTES.guardianReports };
    case "VISIT_FLAG":
    case "VISIT_LOG_CHANGED":
      return { path: item.visitLogId !== null ? ROUTES.visitLog(item.visitLogId) : home };
    case "DEVICE_OFFLINE":
      // `ST-040` 기기 탭
      return { path: item.recipientId !== null ? `${ROUTES.recipient(item.recipientId)}?tab=devices` : home };
    case "ASSIGNMENT_CHANGED":
    case "RECIPIENT_ACTIVATED":
      // 대상자가 자동으로 운영 중이 됨(F-RCP-02 7번): `ST-040`. 대상자 ID가 없으면 홈입니다.
      return { path: item.recipientId !== null ? ROUTES.recipient(item.recipientId) : home };
    case "DOCUMENT_EXTRACTED":
      // 알림에 문서 ID가 없어 문서를 고르지 않은 자리(`CW-031`)를 엽니다. 추출 실패 건의 `CW-030` 분기는 문서 ID가 알림에 실리면 더합니다.
      return { path: ROUTES.extractions };
    case "ACCOUNT_APPROVED":
      // 권한 설정을 마쳤으면 이 화면이 역할별 홈으로 보냅니다.
      return { path: ROUTES.permissions };
    case "SESSION_EXPIRING":
    case "SELF_CHECK":
    case "HELP_REQUEST_LIMITED":
      return { path: home };
  }
}
