// 명세 7장이 컬럼 설명에서 값 목록을 정했지만 `packages/contracts`의 enum에는 아직 없는 것.
// 값이 API·메시지로 나가게 되면 contracts로 옮기고(별도 PR) 여기서는 가져다 씁니다.
import { z } from "zod";

/** `incidents.verification` 서버 최종 확인 결과 (7장 4-4). */
export const Verification = z.enum(["OK", "MISMATCH"]);

/** `reports.ai_status` (7장 4-7). */
export const ReportAiStatus = z.enum(["OK", "FAILED"]);

/** `outbox_messages.queue` (7장 4-5). */
export const OutboxQueue = z.enum(["EMERGENCY", "REPORT"]);

/** `notification_events.source` (7장 4-5). */
export const NotificationEventSource = z.enum(["API", "WORKER", "APP"]);

/** `notifications.dlq_result` DLQ 처리 결과 (7장 4-5, 부록 B 177번). */
export const DlqResult = z.enum(["ADVANCED", "ALREADY_ADVANCED", "STALE_HELD"]);

/** `audit_logs.actor_type` (7장 4-8). */
export const AuditActorType = z.enum(["USER", "DEVICE", "SYSTEM"]);

/** `report_revisions.reason` (7장 4-7). */
export const ReportRevisionReason = z.enum(["GENERATED", "EDITED", "REGENERATED", "REJECTED"]);
