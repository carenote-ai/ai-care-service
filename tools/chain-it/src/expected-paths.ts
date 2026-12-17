// 묶음 1(기반)·2(긴급 핵심)·3(보고 핵심, #117)의 `P0` API 목록 (명세 README 3 "P0 안의 순서", 06장 2 REST API 목록, 02 F-OPS-01).
// Swagger(`/api/docs/json`)에 빠진 경로가 있는지 보는 데 씁니다(이슈 #110 완료 조건 5).
//
// 이슈 #110은 이 목록을 `packages/contracts`에 두라고 적었지만, contracts 변경은 기능 PR과 섞지 않고 별도 PR로 먼저 올립니다(가이드 5장 2번).
// 그래서 지금은 시험 도구 안에 두고, contracts로 옮기는 일은 PR 본문 "확인이 필요한 점"에 남겼습니다.
// 뒤 묶음의 API 이슈가 경로를 더하면 이 목록에 한 줄을 더하고 `pnpm test:chain --only docs`로 확인합니다.

export interface ExpectedPath {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** `/api/v1` 뒤의 경로. 경로 변수는 명세처럼 `{이름}`으로 적습니다. */
  path: string;
  /** 명세 기능 ID */
  feature: string;
  bundle: 1 | 2 | 3;
  /**
   * 아직 병합되지 않은 이슈가 만드는 경로면 그 이슈 번호. 빠져 있어도 실패로 세지 않고 "병합 대기"로 출력합니다.
   * 그 이슈가 병합되면 이 값을 지웁니다.
   */
  pendingIssue?: number;
}

export const EXPECTED_P0_PATHS: readonly ExpectedPath[] = [
  // 묶음 1: 기반 (S0)
  { method: "POST", path: "/users", feature: "F-AUTH-01", bundle: 1 },
  { method: "GET", path: "/users", feature: "F-AUTH-02", bundle: 1 },
  { method: "POST", path: "/users/{userId}/approval", feature: "F-AUTH-02", bundle: 1 },
  { method: "POST", path: "/auth/sessions", feature: "F-AUTH-04", bundle: 1 },
  { method: "POST", path: "/auth/tokens", feature: "F-AUTH-04", bundle: 1 },
  { method: "DELETE", path: "/auth/sessions/current", feature: "F-AUTH-04", bundle: 1 },
  { method: "GET", path: "/users/me", feature: "F-AUTH-05", bundle: 1 },
  { method: "GET", path: "/recipients", feature: "F-RCP-02", bundle: 1 },
  { method: "POST", path: "/recipients", feature: "F-RCP-02", bundle: 1 },
  { method: "GET", path: "/recipients/{recipientId}", feature: "F-RCP-02", bundle: 1 },
  { method: "PATCH", path: "/recipients/{recipientId}", feature: "F-RCP-02", bundle: 1 },
  { method: "GET", path: "/recipients/{recipientId}/assignments", feature: "F-RCP-03", bundle: 1 },
  { method: "PUT", path: "/recipients/{recipientId}/assignments", feature: "F-RCP-03", bundle: 1 },

  // 묶음 2: 긴급 핵심 (F-DET-03·07, F-INC-01~03·10·11, F-ESC-01~05·07~10, F-NTF-01~03·05, F-OPS-07)
  { method: "POST", path: "/devices/{deviceId}/events", feature: "F-DET-03", bundle: 2 },
  { method: "GET", path: "/devices/{deviceId}/state", feature: "F-DET-07", bundle: 2 },
  { method: "GET", path: "/incidents/{incidentId}", feature: "F-INC-02", bundle: 2 },
  { method: "GET", path: "/incidents/{incidentId}/clips", feature: "F-INC-02", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/actions", feature: "F-INC-03", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/close-check-replies", feature: "F-INC-10", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/dispatch-checks", feature: "F-INC-11", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/state-confirmations", feature: "F-ESC-10", bundle: 2 },
  { method: "GET", path: "/emergency-calls", feature: "F-ESC-07", bundle: 2 },
  { method: "GET", path: "/notifications/{notificationId}", feature: "F-NTF-02", bundle: 2 },
  { method: "POST", path: "/notifications/{notificationId}/events", feature: "F-NTF-03", bundle: 2 },
  { method: "POST", path: "/offline-view-logs", feature: "F-OPS-07", bundle: 2 },

  // 묶음 3: 보고 핵심 (F-VLOG-01·02·05·08, F-RPT-01·02·04·05·07·09, F-RPT-08의 보호자 전달). 06장 2-5에서 이 기능의 `P0` 경로만.
  // F-RPT-01·02(생성)는 보고서 큐 처리라 경로가 없고, 보호자 전달은 승인 뒤 워커가 하며 보호자는 `GET /reports`로 봅니다.
  // 민감 항목 펼치기(`P1`), 반려·다시 생성(F-RPT-06, 묶음 4), 기관 PDF와 전달 현황(F-RPT-08 기관 메일, 묶음 4)은 넣지 않습니다.
  { method: "GET", path: "/visit-log-schema", feature: "F-VLOG-01", bundle: 3 },
  { method: "GET", path: "/visit-logs", feature: "F-VLOG-08", bundle: 3 },
  { method: "POST", path: "/visit-logs", feature: "F-VLOG-02", bundle: 3 },
  { method: "GET", path: "/visit-logs/{visitLogId}", feature: "F-VLOG-08", bundle: 3 },
  { method: "PATCH", path: "/visit-logs/{visitLogId}", feature: "F-VLOG-02", bundle: 3 },
  { method: "POST", path: "/visit-logs/{visitLogId}/cancellation", feature: "F-VLOG-02", bundle: 3 },
  { method: "GET", path: "/reports", feature: "F-RPT-04", bundle: 3 },
  { method: "GET", path: "/reports/{reportId}", feature: "F-RPT-04", bundle: 3 },
  { method: "PATCH", path: "/reports/{reportId}", feature: "F-RPT-04", bundle: 3 },
  { method: "GET", path: "/reports/{reportId}/revisions", feature: "F-RPT-04", bundle: 3 },
  { method: "GET", path: "/reports/{reportId}/previews", feature: "F-RPT-05", bundle: 3 },
  { method: "POST", path: "/reports/{reportId}/approval", feature: "F-RPT-05", bundle: 3 },
  { method: "POST", path: "/report-approvals", feature: "F-RPT-05", bundle: 3 },
];
