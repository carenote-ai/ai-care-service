// 이슈 #191 완료 조건을 화면 흐름으로 확인합니다(`AD-010` 관리자 개요). 가짜 경로는 `FakeServer.on`으로 더합니다.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { AdminOverviewResponse } from "@ai-care/contracts";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { error, FakeServer, json, type FakeHandler } from "../../testing/fakeServer";

const OVERVIEW: AdminOverviewResponse = {
  today: { from: "2026-12-17T15:00:00.000Z", to: "2026-12-18T15:00:00.000Z" },
  includeTest: false,
  incidents: {
    total: 5,
    byStatus: { NOTIFYING_1ST: 1, NOTIFYING_2ND: 0, RECOVERY_PENDING: 1, ESCALATED_119: 1, RESOLVED: 2, DISMISSED: 0 },
    inProgress: 2,
    resumedCount: 1,
    overdueCount: 1,
  },
  devices: { online: 8, offline: 2 },
  pendingSignupCount: 3,
  failedPushCount: 4,
  queueBacklogCount: null,
  assignees: { unreachableCount: 1, inactiveCount: 2 },
  dailyReportBatch: { targetDate: "2026-12-17", total: 10, created: 9, ratio: 0.9 },
  lastRestartResult: null,
};

const ok = (data: unknown): Response => json(200, { data, meta: { traceId: "t" } });

function open(handler: FakeHandler) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  server.on("GET", "/admin/overview", handler);
  render(
    <MemoryRouter initialEntries={["/"]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
}

afterEach(cleanup);

describe("AD-010 관리자 개요 (이슈 191)", () => {
  it("서버가 준 숫자를 보이고, 큐 속성을 못 읽으면 0이 아니라 확인 불가로 보인다", async () => {
    open(() => ok(OVERVIEW));
    await screen.findByRole("heading", { name: "오늘의 사건" });
    expect(screen.getByText("승인 대기 가입").nextSibling?.textContent).toBe("3건");
    expect(screen.getByText("끊긴 기기").nextSibling?.textContent).toBe("2대");
    expect(screen.getByText("큐에 남은 작업").nextSibling?.textContent).toBe("확인 불가");
    expect(screen.getByText("마감이 지난 사건").nextSibling?.textContent).toBe("1건");
    expect(screen.getByText("일일 리포트 배치").nextSibling?.textContent).toBe("2026-12-17분 9/10건 (90%)");
    expect(screen.getByText("재기동 후 처리 결과").nextSibling?.textContent).toBe("기록 없음");
  });

  it("오늘 119 전환이 0건이어도 어제 전환된 사건이 진행 중에 있을 수 있어, 진행 중이 세는 범위를 함께 적는다 (이슈 1065, 1129)", async () => {
    open(() => ok({ ...OVERVIEW, incidents: { ...OVERVIEW.incidents, total: 0, byStatus: { NOTIFYING_1ST: 0, NOTIFYING_2ND: 0, RECOVERY_PENDING: 0, ESCALATED_119: 0, RESOLVED: 0, DISMISSED: 0 }, inProgress: 1, resumedCount: 0, overdueCount: 0 } }));
    await screen.findByRole("heading", { name: "오늘의 사건" });
    expect(screen.getByText("119 전환").nextSibling?.textContent).toBe("0 건");
    expect(screen.getByText("진행 중인 사건").nextSibling?.textContent).toBe("1건");
    const note = screen.getByText(/감지한 날과 상관없이 아직 끝나지 않은 사건입니다/);
    expect(note.textContent).toContain("1차·2차 알림 중, 복구 확인 중, 119 전환 뒤 끝내기 전");
    expect(note.textContent).toContain("마감이 지난 사건에는 119로 전환된 사건을 넣지 않습니다");
  });

  it("처음에는 테스트 사건을 뺀 값을 부르고, 체크하면 includeTest=true로 다시 부른다", async () => {
    const queries: string[] = [];
    open(({ url }) => {
      queries.push(url.search);
      return ok(url.searchParams.get("includeTest") === "true" ? { ...OVERVIEW, includeTest: true, incidents: { ...OVERVIEW.incidents, total: 6, byStatus: { ...OVERVIEW.incidents.byStatus, RESOLVED: 3 } } } : OVERVIEW);
    });
    await screen.findByRole("heading", { name: "오늘의 사건" });
    expect(queries).toEqual([""]);
    expect(screen.getByText("전체").nextSibling?.textContent).toBe("5 건");
    fireEvent.click(screen.getByRole("button", { name: "테스트 사건 포함" }));
    await waitFor(() => expect(screen.getByText("전체").nextSibling?.textContent).toBe("6 건"));
    expect(queries).toEqual(["", "?includeTest=true"]);
  });

  it("챙길 숫자를 누르면 그 목록 화면으로 간다", async () => {
    open(() => ok(OVERVIEW));
    await screen.findByRole("heading", { name: "오늘의 사건" });
    const href = (name: RegExp) => screen.getByRole("link", { name }).getAttribute("href");
    expect(href(/진행 중인 사건/)).toBe("/incidents");
    expect(href(/마감이 지난 사건/)).toBe("/incidents");
    expect(href(/승인 대기 가입/)).toBe("/signup-approvals");
    expect(href(/끊긴 기기/)).toBe("/devices");
    expect(href(/오늘 푸시 발송 실패/)).toBe("/delivery-failures");
  });

  it("테스트 포함을 빠르게 두 번 바꾸면 늦게 온 앞 요청의 값은 버린다", async () => {
    let release: (() => void) | null = null;
    open(({ url }) => {
      if (url.searchParams.get("includeTest") !== "true") return ok(OVERVIEW);
      return new Promise<Response>((resolve) => {
        release = () => resolve(ok({ ...OVERVIEW, includeTest: true, incidents: { ...OVERVIEW.incidents, total: 6 } }));
      });
    });
    await screen.findByRole("heading", { name: "오늘의 사건" });
    fireEvent.click(screen.getByRole("button", { name: "테스트 사건 포함" }));
    await waitFor(() => expect(release).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "테스트 사건 포함" }));
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText("전체").nextSibling?.textContent).toBe("5 건");
    expect(screen.getByText(/테스트 사건 제외/)).toBeTruthy();
  });

  it("관리자 권한이 없다는 응답이면 권한 안내를 보인다", async () => {
    open(() => error(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));
    await screen.findByText("관리자 권한이 바뀌었을 수 있습니다.");
  });
});
