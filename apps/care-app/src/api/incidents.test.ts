// `listAllIncidents`(긴급 창이 진행 중 사건을 서버 목록과 맞출 때, #240): 커서를 따라 끝까지 받고 상태 거르기를 여러 번 싣습니다.
// `recordAction`: 응답을 contracts의 `ActionResponse`로 확인합니다.
// `saveIncidentOutcome`(#160): 응답을 contracts의 `IncidentOutcomeResponse`(사건 상세)로 확인합니다.
import { describe, expect, it } from "vitest";
import { createHarness } from "../testing/renderApp.js";
import { createHttp } from "./client.js";
import { NetworkError } from "./client.js";
import { INCIDENT_LIST_MAX_LIMIT, listAllIncidents, recordAction, saveIncidentOutcome } from "./incidents.js";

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

describe("recordAction", () => {
  const request = { clientRequestId: "req-1", actionType: "ON_SITE", closeMethod: "VISIT" } as const;
  const httpReturning = (data: unknown) =>
    createHttp({
      baseUrl: "/api/v1",
      fetch: (async () => new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status: 200 })) as typeof fetch,
      appVersion: "0.0.0",
    });

  it("contracts 모양의 응답은 그대로 돌려준다", async () => {
    const data = {
      incidentId: "10000000-0000-4000-8000-000000000001",
      status: "RESOLVED",
      action: { id: "50000000-0000-4000-8000-000000000001", actionType: "ON_SITE", actedBy: "20000000-0000-4000-8000-000000000001", actedAt: "2026-12-08T05:00:00.000Z" },
    };
    await expect(recordAction(httpReturning(data), "10000000-0000-4000-8000-000000000001", request)).resolves.toEqual(data);
  });

  it("스키마와 다른 응답(조치가 없음, 상태 값이 틀림)은 저장 결과로 믿지 않고 NetworkError로 던진다", async () => {
    for (const data of [{ incidentId: "10000000-0000-4000-8000-000000000001", status: "RESOLVED" }, { incidentId: "x", status: "DONE", action: null }, null]) {
      await expect(recordAction(httpReturning(data), "10000000-0000-4000-8000-000000000001", request)).rejects.toBeInstanceOf(NetworkError);
    }
  });
});

describe("saveIncidentOutcome", () => {
  it("PUT /incidents/{id}/outcome으로 보내고, 저장한 뒤의 사건 상세를 돌려준다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    const incident = h.server.incidents.create({ silent: true, status: "RESOLVED", timer: null, dueInSec: null, action: { actionType: "ON_SITE", by: "SELF" } });
    const detail = await h.services.api.saveIncidentOutcome(incident.id, { outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" });
    expect(detail).toMatchObject({ id: incident.id, outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" });
    expect(h.server.requests.some((r) => r.method === "PUT" && r.path === `/incidents/${incident.id}/outcome`)).toBe(true);
  });

  it("응답이 사건 상세 모양이 아니면 NetworkError로 던진다", async () => {
    const http = createHttp({
      baseUrl: "/api/v1",
      fetch: (async () => new Response(JSON.stringify({ data: { id: "x" }, meta: { traceId: "t" } }), { status: 200 })) as typeof fetch,
      appVersion: "0.0.0",
    });
    await expect(saveIncidentOutcome(http, "10000000-0000-4000-8000-000000000001", { outcome: "REAL_FALL", falseAlarmReason: null })).rejects.toBeInstanceOf(NetworkError);
  });
});
