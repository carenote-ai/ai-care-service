// 명세 7장의 Drizzle 스키마. SQL 원본은 `packages/shared/db/migrations/`이고,
// 둘이 어긋나지 않는지는 `schema.db.test.ts`가 실제 DB와 대조합니다.
//
// 이 이슈(#79)가 만들지 않는 표: `recipient_devices`·`recipient_registration_codes`(#169),
// `admin_backup_codes`(#172가 202612201200 마이그레이션으로 넣음). (`user_absences`는 #194가 202612181730 마이그레이션으로 넣음)
// 뷰 `ml_training_incidents`(#201)와 `ml_shadow_incidents`(#203)는 마이그레이션 SQL에만 둡니다. 그 표를 쓰는 이슈가 자기 마이그레이션으로 넣습니다.
import type { FieldPurpose } from "../../crypto/field-cipher.js";

export * from "./accounts.js";
export * from "./devices.js";
export * from "./incidents.js";
export * from "./ml.js";
export * from "./notifications.js";
export * from "./recipients.js";
export * from "./report-chunks.js";
export * from "./reports.js";
export * from "./settings.js";
export * from "./visits.js";
export {
  AuditActorType,
  DlqResult,
  NotificationEventSource,
  OutboxQueue,
  ReportAiStatus,
  ReportRevisionReason,
  Verification,
} from "./values.js";

/**
 * 암호화 컬럼과 KMS encryption context `purpose` (명세 7장 1).
 * 이 컬럼에는 `FieldCipher.encrypt`의 결과만 넣습니다.
 */
export const ENCRYPTED_COLUMNS = {
  users: { phone_enc: "phone", email_enc: "email" },
  recipients: {
    address_detail_enc: "address",
    phone_enc: "phone",
    emergency_contacts_enc: "contact",
    health_notes_enc: "health",
  },
  emergency_calls: { payload_enc: "emergency_call" },
} as const satisfies Record<string, Record<string, FieldPurpose>>;
