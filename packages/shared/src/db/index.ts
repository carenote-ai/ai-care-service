// `@ai-care/shared/db`: 명세 7장의 Drizzle 스키마와 마이그레이션 실행기.
// API·워커·DLQ 처리기가 같은 표 정의를 씁니다. 서비스마다 표를 다시 정의하지 않습니다.
export * as schema from "./schema/index.js";
export { ENCRYPTED_COLUMNS } from "./schema/index.js";
export { loadMigrations, migrateDown, migrateUp, MIGRATIONS_DIR, type Migration } from "./migrate.js";
export { createAuditStore } from "./audit-store.js";
export { syncMlViewSettings } from "./ml-view-settings.js";
