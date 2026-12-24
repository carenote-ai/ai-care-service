// 화면 경로. 화면 ID는 명세 05장입니다. 아직 만들지 않은 화면은 경로 자리만 둡니다(자리 화면이 대신 보임).
export const ROUTES = {
  start: "/", // CM-001
  login: "/login", // CM-010
  recipientRegister: "/recipient/register", // RC-001 (대상자 폰 등록, #169)
  recipientHome: "/recipient", // RC-010 (대상자 메인. 도움 요청 버튼은 #171)
  newPassword: "/password/new", // CM-011 (화면은 #163)
  signupCareWorker: "/signup/care", // CM-020
  signupGuardian: "/signup/guardian", // CM-021
  terms: "/terms", // CM-022
  pendingApproval: "/pending", // CM-030
  permissions: "/permissions", // CM-040
  myInfo: "/me", // CM-060
  recipient: (recipientId: string) => `/recipients/${recipientId}`, // ST-040 (담당자 공통)
  careWorkerHome: "/cw", // CW-010
  visitLogs: "/cw/visit-logs", // CW-040
  newVisitLog: "/cw/visit-logs/new", // CW-020 (새 기록, `?recipientId=`로 대상자를 고른 채 열 수 있음)
  editVisitLog: (visitLogId: string) => `/cw/visit-logs/${visitLogId}/edit`, // CW-020 (수정)
  visitLog: (visitLogId: string) => `/visit-logs/${visitLogId}`, // ST-050 (담당자 공통)
  pdfUpload: "/cw/pdf", // CW-030
  socialWorkerHome: "/sw", // SW-010
  socialWorkerRecipients: "/sw/recipients", // SW-050 (대상자 관리, #485)
  newManagedRecipient: "/sw/recipients/new", // SW-051 (새 등록)
  editManagedRecipient: (recipientId: string) => `/sw/recipients/${recipientId}/edit`, // SW-051 (수정)
  staffAssignment: (recipientId: string) => `/sw/recipients/${recipientId}/assignments`, // SW-052 (담당자 배정, #957)
  socialWorkerReports: "/sw/reports", // SW-020
  socialWorkerReport: (reportId: string) => `/sw/reports/${reportId}`, // SW-030
  reportDeliveries: (reportId: string) => `/sw/reports/${reportId}/deliveries`, // SW-033
  guardianHome: "/gd", // GD-010
  guardianReports: "/gd/reports", // GD-030
  guardianReportView: (reportId: string) => `/gd/reports/${reportId}`, // GD-031
  guardianIncident: (incidentId: string) => `/gd/incidents/${incidentId}`, // GD-020
  guardianLink: "/gd/recipients/new", // GD-040 (어르신 추가, #1002)
  incidents: "/incidents", // ST-030
  incident: (incidentId: string) => `/incidents/${incidentId}`, // ST-020
  report: (reportId: string, section: number) => `/reports/${reportId}?section=${section}`, // ST-060 (담당자 공통)
  guardianReport: (reportId: string, section: number) => `/gd/reports/${reportId}?section=${section}`, // GD-031
  statistics: "/sw/statistics", // SW-040 (#190)
  notifications: "/notifications", // CM-050 (#180)
  supplements: "/supplements", // ST-070
  supplement: (reportId: string) => `/supplements/${reportId}`, // ST-071
  extractions: "/cw/extractions", // CW-031 (문서를 고르지 않은 자리. 들어오면 CW-040으로 넘김, #1162)
  extraction: (documentId: string) => `/cw/extractions/${documentId}`, // CW-031
} as const;
