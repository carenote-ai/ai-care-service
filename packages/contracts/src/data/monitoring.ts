// 화면 응답의 공통 구조 (명세 6장 8-4~8-6): 대시보드, 홈 요약, 사건 타임라인.
import { z } from "zod";
import { ActivationMissing, EscalationPhase, IncidentStatus, IncidentType } from "../enums/index.js";
import { DateTime, Uuid } from "../common.js";

// ── 8-4 대시보드 `GET /recipients?view=dashboard`의 `data[]`와 `meta.summary` ──

/** 판단 규칙은 F-MON-01, 계산은 서버. */
export const DashboardLevel = z.enum(["DANGER", "CAUTION", "NORMAL"]);
export type DashboardLevel = z.infer<typeof DashboardLevel>;

/** "지연"·"미조치" 배지는 없앴습니다(회의1202 확인 1·5·8, 32번). `FALSE_CALL_WARNING`은 관리자만. */
export const DashboardBadge = z.enum([
  "INCIDENT_ACTIVE",
  "INCIDENT_UNOBSERVED",
  "RECOVERY_PENDING",
  "ESCALATED_119",
  "LYING_CHECK",
  "DEVICE_OFFLINE",
  "TOO_DARK",
  "VISIT_FLAG",
  "FALSE_CALL_WARNING",
]);
export type DashboardBadge = z.infer<typeof DashboardBadge>;

/**
 * `status=PREPARING`으로 부른 응답의 항목마다 `activationMissing`(못 채운 조건, 명세 06장 8-4, 부록 B 356번 `[제안]`)이 있습니다.
 * 기본 호출(운영 중 대상자)에는 칸이 없습니다. 생활지원사 홈 `CW-010`의 "운영 준비 중" 구역이 씁니다.
 */
export const DashboardItem = z.looseObject({
  id: Uuid,
  name: z.string(),
  level: DashboardLevel,
  badges: z.array(DashboardBadge),
  lastMotionAt: DateTime.nullable(),
  hasVisitLogToday: z.boolean(),
  devices: z.looseObject({
    total: z.number().int().nonnegative(),
    offline: z.number().int().nonnegative(),
    tooDark: z.number().int().nonnegative(),
  }),
  activeIncident: z
    .looseObject({
      id: Uuid,
      type: IncidentType,
      status: IncidentStatus,
      nextPhase: EscalationPhase.nullable(),
    })
    .nullable(),
  activationMissing: z.array(ActivationMissing).optional(),
});
export type DashboardItem = z.infer<typeof DashboardItem>;

export const DashboardSummary = z.looseObject({
  activeIncidents: z.number().int().nonnegative(),
  lyingChecks: z.number().int().nonnegative(),
  pendingReports: z.number().int().nonnegative(),
  offlineDevices: z.number().int().nonnegative(),
});
export type DashboardSummary = z.infer<typeof DashboardSummary>;

// ── 8-5 홈 요약 `GET /users/me/summary`의 `data` ──

export const HomeSummary = z.looseObject({
  activeIncidents: z.number().int().nonnegative(),
  supplementRequests: z.number().int().nonnegative(),
  pendingExtractions: z.number().int().nonnegative(),
  pendingReports: z.number().int().nonnegative(),
  unreadNotifications: z.number().int().nonnegative(),
  isPushReachable: z.boolean(),
});
export type HomeSummary = z.infer<typeof HomeSummary>;

// ── 8-6 사건 타임라인 `GET /incidents/{incidentId}/timeline`의 `data[]` ──
// 보호자에게는 이 API를 주지 않습니다.

/** `REALERT`·`DELAYED`는 없앴습니다. */
export const TimelineKind = z.enum([
  "DETECTED",
  "LATE_RECORD",
  "PUSH_SENT",
  "PUSH_DELIVERED",
  "PUSH_READ",
  "PUSH_FAILED",
  "STEP_CHANGED",
  "RECHECK",
  "UNOBSERVED",
  "CALL_HOLD",
  "RECOVERED",
  "RESUMED",
  "HELP_REQUESTED",
  "SELF_CHECK",
  "ESCALATED_119",
  "CALL_ACCEPTED",
  "CALL_FAILED",
  "ACTION",
  "CONTACT_VIEW_EXTENDED",
  "DISPATCH_CHECK",
  "CLOSE_CHECK",
  "OUTCOME",
  "NOTE",
  "CLOSED",
]);
export type TimelineKind = z.infer<typeof TimelineKind>;

/** 타임라인 줄의 출처. 자동 기록과 담당자 입력. */
export const TimelineSource = z.enum(["AUTO", "INPUT"]);
export type TimelineSource = z.infer<typeof TimelineSource>;

/** `detail`은 종류마다 다르고 개인정보를 넣지 않습니다. */
export const TimelineEntry = z.looseObject({
  at: DateTime,
  kind: TimelineKind,
  source: TimelineSource,
  detail: z.record(z.string(), z.unknown()),
});
export type TimelineEntry = z.infer<typeof TimelineEntry>;
