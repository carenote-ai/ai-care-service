// `listAllIncidents`(긴급 창이 진행 중 사건을 서버 목록과 맞출 때, #240): 커서를 따라 끝까지 받고 상태 거르기를 여러 번 싣습니다.
import { describe, expect, it } from "vitest";
import { createHarness } from "../testing/renderApp.js";
import { createHttp } from "./client.js";
import { INCIDENT_LIST_MAX_LIMIT, listAllIncidents } from "./incidents.js";

describe("listAllIncidents", () => {
  it("한 쪽(최대 100건)보다 많아도 커서를 따라 끝까지 받고, 진행 중 상태만 거른다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    for (let i = 0; i < 130; i += 1) h.server.incidents.create({ silent: true });
    h.server.incidents.create({ silent: true, status: "RESOLVED", timer: null });
    const before = h.server.requests.length;
    const items = await h.services.api.listAllIncidents({ status: ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] });
    expect(items).toHaveLength(130);
    expect(new Set(items.map((i) => i.id)).size).toBe(130);
    expect(items.every((i) => i.status === "NOTIFYING_1ST")).toBe(true);
    const lists = h.server.requests.slice(before).filter((r) => r.path.startsWith("/incidents?"));
    expect(lists).toHaveLength(2);
    expect(lists[0]!.path).toBe(
      `/incidents?status=NOTIFYING_1ST&status=NOTIFYING_2ND&status=RECOVERY_PENDING&status=ESCALATED_119&limit=${INCIDENT_LIST_MAX_LIMIT}`,
    );
    expect(lists[1]!.path).toContain("cursor=");
  });

  it("서버가 같은 커서를 되풀이해도 무한히 부르지 않고, 겹친 줄은 한 번만 담는다", async () => {
    let calls = 0;
    const item = (id: string) => ({ id, status: "NOTIFYING_1ST" });
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ data: [item("a"), item(calls === 1 ? "b" : "a")], meta: { nextCursor: "same", traceId: "t" } }), { status: 200 });
    }) as typeof fetch;
    const http = createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" });
    const items = await listAllIncidents(http);
    expect(items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(calls).toBe(2);
  });
});
