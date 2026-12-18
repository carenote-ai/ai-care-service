// 기능별 API 객체를 펼쳐 합치므로, 호출 이름이 겹치면 뒤의 것이 앞의 것을 조용히 덮어씁니다. 겹치는지 확인합니다.
import { describe, expect, it } from "vitest";
import { createAdminApi } from "./index";
import { createAuditApi } from "./audit";
import { createAuthApi } from "./auth";
import type { Http } from "./client";
import { createDevicesApi } from "./devices";
import { createGuardiansApi } from "./guardians";
import { createIncidentsApi } from "./incidents";
import { createOrganizationsApi } from "./organizations";
import { createOverviewApi } from "./overview";
import { createRecipientPhonesApi } from "./recipientPhones";
import { createRecipientsApi } from "./recipients";
import { createReportsApi } from "./reports";
import { createSettingsApi } from "./settings";
import { createSignupApprovalsApi } from "./signupApprovals";
import { createUsersApi } from "./users";

describe("AdminApi 조립", () => {
  it("기능별 파일의 호출 이름이 서로 겹치지 않는다", () => {
    const http = { anon: {} as Http, authed: {} as Http };
    const parts = [
      createAuthApi, createRecipientsApi, createGuardiansApi, createSignupApprovalsApi, createUsersApi, createOrganizationsApi,
      createDevicesApi, createRecipientPhonesApi, createIncidentsApi, createReportsApi, createAuditApi, createSettingsApi, createOverviewApi,
    ].map((create) => Object.keys(create(http)));
    const all = parts.flat();
    expect(new Set(all).size, `겹친 이름: ${all.filter((n, i) => all.indexOf(n) !== i).join(", ")}`).toBe(all.length);
    const api = createAdminApi({ baseUrl: "/api/v1", fetch: globalThis.fetch }, { getAccessToken: () => null, refreshAccessToken: async () => false, handleSessionLost: () => {} });
    expect(Object.keys(api).sort()).toEqual([...all].sort());
  });
});
