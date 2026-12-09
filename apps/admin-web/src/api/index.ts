// admin-web이 부르는 API의 다시 내보내기와 조립만 합니다. 호출은 기능별 파일(`auth.ts`, `recipients.ts` …)에 있습니다.
// 새 호출은 해당 기능 파일의 인터페이스·구현에 더하고, 이 파일은 고치지 않습니다.
import { createAuthApi, type AuthApi } from "./auth.js";
import { createAuditApi, type AuditApi } from "./audit.js";
import { createDevicesApi, type DevicesApi } from "./devices.js";
import { createHttp, type HttpConfig, type SessionPort } from "./client.js";
import { createIncidentsApi, type IncidentsApi } from "./incidents.js";
import { createOrganizationsApi, type OrganizationsApi } from "./organizations.js";
import { createRecipientsApi, type RecipientsApi } from "./recipients.js";
import { createReportsApi, type ReportsApi } from "./reports.js";
import { createSettingsApi, type SettingsApi } from "./settings.js";
import { createUsersApi, type UsersApi } from "./users.js";

export { ApiError, isForbidden, NetworkError, type SessionPort } from "./client.js";
export type { LoginResponse, Me, RecipientListItem, TokenRefreshResponse } from "@ai-care/contracts";
export { RECIPIENT_PAGE_SIZE, type RecipientPage } from "./recipients.js";

/** 기능별 인터페이스의 합입니다. */
export type AdminApi = AuthApi & RecipientsApi & UsersApi & OrganizationsApi & DevicesApi & IncidentsApi & ReportsApi & AuditApi & SettingsApi;

/**
 * `session`은 인증이 필요한 호출에만 이어 줍니다(`authed`). 로그인·갱신은 `anon`으로 부릅니다.
 */
export function createAdminApi(config: HttpConfig, session: SessionPort): AdminApi {
  const http = { anon: createHttp(config), authed: createHttp(config, session) };
  return {
    ...createAuthApi(http),
    ...createRecipientsApi(http),
    ...createUsersApi(http),
    ...createOrganizationsApi(http),
    ...createDevicesApi(http),
    ...createIncidentsApi(http),
    ...createReportsApi(http),
    ...createAuditApi(http),
    ...createSettingsApi(http),
  };
}
