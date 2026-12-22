// 서버가 `view=dashboard`를 아직 몰라 기본 대상자 목록을 줘도 홈이 깨지지 않게, 형식이 맞지 않으면 오류로 던집니다(실제 서버 점검, #274).
import { describe, expect, it } from "vitest";
import { createHttp, NetworkError, type Http } from "./client.js";
import { getDashboard, listAllDashboardRecipients, listDashboardRecipients, listGuardianRecipients, listOfflineCache } from "./recipients.js";

function httpReturning(data: unknown) {
  const fetchImpl = (async () => new Response(JSON.stringify({ data, meta: { nextCursor: null, traceId: "t" } }), { status: 200 })) as typeof fetch;
  return createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" });
}

const dashboardItem = {
  id: "10000000-0000-4000-8000-000000000001",
  name: "가상대상자01",
  level: "NORMAL",
  badges: [],
  lastMotionAt: null,
  hasVisitLogToday: false,
  devices: { total: 2, offline: 0, tooDark: 0 },
  activeIncident: null,
};

describe("listDashboardRecipients", () => {
  it("대시보드 모양이면 그대로 돌려준다", async () => {
    const items = await listDashboardRecipients(httpReturning([dashboardItem]));
    expect(items).toHaveLength(1);
    expect(items[0]!.activeIncident).toBeNull();
  });

  it("서버가 기본 목록(level·activeIncident 없음)을 주면 NetworkError로 던져 화면이 오류 상태를 보인다", async () => {
    const plain = { id: dashboardItem.id, recipientCode: "TEST-S01", name: "가상대상자01", status: "ACTIVE", addressRegion: "○○시 ○○동" };
    await expect(listDashboardRecipients(httpReturning([plain]))).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("listDashboardRecipients: 21명 이상 (이슈 1068)", () => {
  it("첫 쪽만 받지 않고 커서를 따라 모두 받는다", async () => {
    const all = Array.from({ length: 25 }, (_, i) => ({ ...dashboardItem, id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}` }));
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const from = Number(new URL(String(input), "http://x").searchParams.get("cursor") ?? 0);
      return new Response(JSON.stringify({ data: all.slice(from, from + 20), meta: { nextCursor: from + 20 < all.length ? String(from + 20) : null, traceId: "t" } }), { status: 200 });
    }) as typeof fetch;
    const items = await listDashboardRecipients(createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" }));
    expect(items).toHaveLength(25);
  });
});

describe("listGuardianRecipients", () => {
  const item = {
    id: dashboardItem.id,
    name: "가상대상자01",
    phone: null,
    condition: "NORMAL",
    activeIncident: null,
    lastReportDeliveredAt: null,
    agency: { name: "테스트 기관", phone: "02-000-0000" },
  };

  it("허용 목록 형식이면 그대로 돌려준다", async () => {
    expect(await listGuardianRecipients(httpReturning([item]))).toHaveLength(1);
  });

  it("점수·기기 상태 같은 허용 목록 밖 필드가 끼면 NetworkError로 던진다", async () => {
    await expect(listGuardianRecipients(httpReturning([{ ...item, devices: { total: 1 } }]))).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("listAllDashboardRecipients", () => {
  const make = (n: number) => ({ ...dashboardItem, id: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `가상대상자${n}` });

  it("21명 이상이어도 커서를 끝까지 따라가 모두 받고, 겹친 줄은 한 번만 담는다", async () => {
    const all = Array.from({ length: 45 }, (_, i) => make(i + 1));
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://x");
      calls.push(`${url.pathname}${url.search}`);
      const cursor = url.searchParams.get("cursor");
      const from = cursor ? Number(cursor) : 0;
      // 쪽 사이에 한 줄이 겹쳐 오는 서버를 흉내 냅니다.
      const page = all.slice(Math.max(0, from - 1), from + 20);
      const nextCursor = from + 20 < all.length ? String(from + 20) : null;
      return new Response(JSON.stringify({ data: page, meta: { nextCursor, traceId: "t" } }), { status: 200 });
    }) as typeof fetch;
    const http = createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" });
    const items = await listAllDashboardRecipients(http);
    expect(items).toHaveLength(45);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("limit=100");
    expect(calls[1]).toContain("cursor=20");
  });

  it("서버가 같은 커서를 되풀이해도 멈춘다", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ data: [make(1)], meta: { nextCursor: "same", traceId: "t" } }), { status: 200 })) as typeof fetch;
    const http = createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" });
    expect(await listAllDashboardRecipients(http)).toHaveLength(1);
  });

  it("대시보드 모양이 아니면 NetworkError로 던진다", async () => {
    await expect(listAllDashboardRecipients(httpReturning([{ id: dashboardItem.id }]))).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("getDashboard (SW-010, 이슈 161)", () => {
  const summary = { activeIncidents: 1, lyingChecks: 0, pendingReports: 4, offlineDevices: 2 };
  const make = (n: number) => ({ ...dashboardItem, id: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `가상대상자${n}` });

  it("대상자를 커서 끝까지 받고, 상단 요약은 첫 쪽의 meta.summary를 쓴다", async () => {
    const all = Array.from({ length: 130 }, (_, i) => make(i + 1));
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://x");
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const nextCursor = from + 100 < all.length ? String(from + 100) : null;
      // 둘째 쪽의 요약은 다르게 줘서 첫 쪽 값을 쓰는지 봅니다.
      const pageSummary = from === 0 ? summary : { ...summary, pendingReports: 99 };
      return new Response(JSON.stringify({ data: all.slice(from, from + 100), meta: { nextCursor, summary: pageSummary, traceId: "t" } }), { status: 200 });
    }) as typeof fetch;
    const view = await getDashboard(createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" }));
    expect(view.items).toHaveLength(130);
    expect(view.summary).toEqual(summary);
  });

  it("meta.summary가 없거나 형식이 다르면 NetworkError로 던진다", async () => {
    await expect(getDashboard(httpReturning([dashboardItem]))).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("listOfflineCache", () => {
  const item = { id: "11111111-1111-4111-8111-111111111111", recipientCode: "RC-0001", name: "김순자", phone: null };
  const page = (data: unknown, nextCursor: string | null) => ({ data, meta: { nextCursor } });

  it("커서를 끝까지 읽어 한 목록으로 돌려준다", async () => {
    const paths: string[] = [];
    const item2 = { ...item, id: "22222222-2222-4222-8222-222222222222", recipientCode: "RC-0002" };
    const http = {
      requestPage: async (_method: string, path: string) => {
        paths.push(path);
        return path.includes("cursor=c1") ? page([item2], null) : page([item], "c1");
      },
    } as unknown as Http;
    expect(await listOfflineCache(http)).toEqual([item, item2]);
    expect(paths[0]).toContain("view=offline-cache");
  });

  it("허용 목록 밖의 칸(주소)이 있는 응답은 저장하지 않고 던진다", async () => {
    const http = { requestPage: async () => page([{ ...item, address: "서울" }], null) } as unknown as Http;
    await expect(listOfflineCache(http)).rejects.toThrow("서버 응답 형식");
  });
});
