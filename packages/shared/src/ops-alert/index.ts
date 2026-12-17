// `@ai-care/shared`의 운영·장애 알림(F-NTF-05, #80). 부르는 쪽은 각 기능 이슈이고, 여기서는 함수와 내용 형식, 중복 방지 규칙만 둡니다.
export {
  checkSubject,
  OPS_ALERT_CATALOG,
  OPS_ALERT_KINDS,
  opsAlertDedupeKey,
  opsAlertInputSchema,
  opsAlertLevel,
  opsAlertReasonText,
  renderOpsAlert,
  type OpsAlertCatalogEntry,
  type OpsAlertInput,
  type OpsAlertKind,
  type OpsAlertLevel,
  type OpsAlertSubject,
} from "./catalog.js";
export { createMemoryDedupe, createPgDedupe, OPS_ALERT_MESSAGE_TYPE, type OpsAlertDedupe, type Queryable } from "./dedupe.js";
export { FakeOpsAlertTransport, type OpsAlertTransport, type OpsAlertTransportResult } from "./transport.js";
export {
  createDiscordTransport,
  createOpsAlertTransportFromEnv,
  OPS_ALERT_PROVIDER_ENV,
  OPS_WEBHOOK_ENV,
  type DiscordTransportOptions,
  type FetchLike,
  type TransportFromEnvOptions,
} from "./discord-transport.js";
export { createOpsAlerter, opsAlertPolicyFromConfig, type OpsAlertPolicy, type OpsAlertResult, type OpsAlerterOptions, type SendOpsAlert } from "./send.js";
export {
  alertConfigInvalid,
  CONFIG_INVALID_REASON,
  loadAppliedConfigForStartupWithAlert,
  opsAlertPolicyFromRawConfig,
  type ConfigInvalidAlertOptions,
} from "./config-invalid.js";
