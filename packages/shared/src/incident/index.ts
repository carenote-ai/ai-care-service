// `@ai-care/shared/incident`: 사건을 다루는 api·worker·dlq-handler가 함께 쓰는 함수 (이슈 #100).
export { DISPLAY_NO_KIND, formatDisplayNo, insertWithDisplayNo, parseDisplaySeq } from "./display-no.js";
export { recordIncidentEvent, type IncidentEventInput } from "./incident-events.js";
export { requestIncidentNotification, type IncidentNotificationInput, type IncidentNotificationResult } from "./incident-notification.js";
export { kstAge, kstDateKey, kstTimeLabel } from "./kst.js";
export { lockRecipientIncidents } from "./locks.js";
export {
  CLOSE_METHOD_LABEL,
  INCIDENT_NOTIFICATION_TEMPLATES,
  INCIDENT_NOTIFICATION_TYPES,
  renderIncidentNotification,
  type IncidentNotificationContext,
  type IncidentNotificationTemplate,
} from "./notification-templates.js";
export { loadIncidentTimeline, noteEntry, type TimelineSourceIncident } from "./timeline.js";
