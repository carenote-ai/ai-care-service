// 서버가 `view=dashboard`를 아직 몰라 기본 대상자 목록을 줘도 홈이 깨지지 않게, 형식이 맞지 않으면 오류로 던집니다(실제 서버 점검, #274).
import { describe, expect, it } from "vitest";
import { createHttp, NetworkError } from "./client.js";
import { listDashboardRecipients, listGuardianRecipients } from "./recipients.js";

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
