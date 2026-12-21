// 이슈 #415: `AD-060` "모의 낙상" 구역(명세 F-ADM-05, 05장 9·11, 흐름 24)을 가짜 서버로 확인합니다.
// 가짜 경로는 `testing/fakeServer.ts`를 고치지 않고 `server.on(...)`으로 등록합니다(#438 확장 지점).
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { ROUTES } from "../../routes";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { incident, installHistoryFakes } from "../../testing/fake/incidentHistory";
import { error, FakeServer, json, TEST_PASSWORD } from "../../testing/fakeServer";

const SIMULATOR = "50000000-0000-4000-8000-000000000003";
const OTHER = "50000000-0000-4000-8000-000000000009";
const INCIDENT = "00000000-0000-4000-8000-0000000000e1";
const OPEN_INCIDENT = "00000000-0000-4000-8000-0000000000e2";

function targets(enabled: boolean, devices: Array<{ deviceId: string; label: string; recipientCode: string; activeIncidentId: string | null }> = []) {
  return () => json(200, { data: { enabled, devices }, meta: { traceId: "t" } });
}

async function openIncidents(server: FakeServer) {
  // 같은 화면의 사건 표(#137)가 부르는 경로도 가짜로 둡니다.
  const history = installHistoryFakes(server);
  const services = createServices(server.fetch, "/api/v1");
  render(
    <MemoryRouter initialEntries={[ROUTES.incidents]}>
      <SessionProvider services={services}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-A01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: TEST_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "사건 모니터", level: 1 });
  return history;
}

afterEach(cleanup);

describe("AD-060 사건 모니터의 모의 낙상 구역 (이슈 415)", () => {
  it("메뉴의 '사건 모니터'가 열리는 화면이 된다", async () => {
    const server = new FakeServer().on("GET", "/mock-fall-targets", targets(false));
    await openIncidents(server);
    expect(within(screen.getByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "사건 모니터" })).toBeTruthy();
  });

  it("스위치가 꺼진 환경에서는 구역이 보이지 않는다", async () => {
    const server = new FakeServer().on("GET", "/mock-fall-targets", targets(false));
    await openIncidents(server);
    await screen.findByRole("table", { name: "사건 목록" });
    expect(server.requests.some((r) => r.path === "/mock-fall-targets")).toBe(true);
    expect(screen.queryByRole("heading", { name: "모의 낙상" })).toBeNull();
    expect(screen.queryByRole("button", { name: "모의 낙상 보내기" })).toBeNull();
  });

  it("목록을 불러오지 못하면(관리자 권한 없음 등) 구역을 그리지 않는다", async () => {
    const server = new FakeServer().on("GET", "/mock-fall-targets", () => error(403, "AUTH_ROLE_FORBIDDEN", "이 기능을 쓸 권한이 없습니다."));
    await openIncidents(server);
    await screen.findByRole("table", { name: "사건 목록" });
    expect(screen.queryByRole("heading", { name: "모의 낙상" })).toBeNull();
  });

  it("켜진 환경: 기기·각본(기본 누움 계속)·안내 문구를 보이고, 확인 창을 거쳐 보내면 사건 번호와 타임라인 링크를 보인다", async () => {
    const server = new FakeServer()
      .on("GET", "/mock-fall-targets", targets(true, [{ deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: null }]))
      .on("POST", "/mock-falls", () =>
        json(201, { data: { incidentId: INCIDENT, displayNo: "FALL-20261212-0001", scenario: "LYING", status: "NOTIFYING_1ST" }, meta: { traceId: "t" } }),
      );
    await openIncidents(server);
    await screen.findByRole("heading", { name: "모의 낙상" });
    expect(screen.getByText(/모의 낙상도 실제 담당자에게 긴급 알림을 보내고/)).toBeTruthy();
    expect((screen.getByRole("radio", { name: "누움 계속" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("radio", { name: "회복" })).toBeTruthy();

    // 기기를 고르기 전에는 누를 수 없습니다.
    const send = screen.getByRole("button", { name: "모의 낙상 보내기" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "시뮬레이터 · TEST-S01" }));
    expect(send.disabled).toBe(false);
    fireEvent.click(send);

    // 확인 창: 기기·각본과 경고 문구. 누르기 전에는 서버에 보내지 않습니다.
    const dialog = await screen.findByRole("dialog", { name: "모의 낙상 보내기" });
    expect(within(dialog).getByText("기기: 시뮬레이터 · TEST-S01")).toBeTruthy();
    expect(within(dialog).getByText("각본: 누움 계속")).toBeTruthy();
    expect(within(dialog).getByText("실제 담당자에게 긴급 알림이 갑니다. 보내시겠습니까?")).toBeTruthy();
    expect(server.requests.some((r) => r.path === "/mock-falls")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "보내기" }));

    await screen.findByText("모의 낙상을 보냈습니다.");
    expect(screen.getByText(/FALL-20261212-0001/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "사건 타임라인 열기" }).getAttribute("href")).toBe(`/incidents?incidentId=${INCIDENT}`);
    expect(server.requests.find((r) => r.method === "POST" && r.path === "/mock-falls")?.body).toEqual({ deviceId: SIMULATOR, scenario: "LYING" });

    // 링크를 누르면 같은 화면의 타임라인 창(#137)이 그 사건 ID로 열립니다.
    fireEvent.click(screen.getByRole("link", { name: "사건 타임라인 열기" }));
    await screen.findByRole("dialog", { name: /타임라인/ });
    expect(server.requests.some((r) => r.path === `/incidents/${INCIDENT}/timeline`)).toBe(true);
  });

  it("보내면 새로 고침을 누르지 않아도 사건 표 맨 위에 새 사건이 나온다 (이슈 1039)", async () => {
    let history: Awaited<ReturnType<typeof openIncidents>> | null = null;
    const server = new FakeServer()
      .on("GET", "/mock-fall-targets", targets(true, [{ deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: null }]))
      .on("POST", "/mock-falls", () => {
        history?.incidents.unshift(incident(9, { displayNo: "FALL-20261212-0009", isTest: true }));
        return json(201, { data: { incidentId: INCIDENT, displayNo: "FALL-20261212-0009", scenario: "LYING", status: "NOTIFYING_1ST" }, meta: { traceId: "t" } });
      });
    history = await openIncidents(server);
    await screen.findByRole("rowheader", { name: "INC-20261208-0001" });
    expect(screen.queryByRole("rowheader", { name: /FALL-20261212-0009/ })).toBeNull();
    fireEvent.click(await screen.findByRole("radio", { name: "시뮬레이터 · TEST-S01" }));
    fireEvent.click(screen.getByRole("button", { name: "모의 낙상 보내기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "모의 낙상 보내기" })).getByRole("button", { name: "보내기" }));
    await screen.findByText("모의 낙상을 보냈습니다.");
    await screen.findByRole("rowheader", { name: /FALL-20261212-0009/ });
    const rows = screen.getAllByRole("rowheader", { name: /FALL-20261212-0009|INC-20261208-0001/ });
    expect(rows[0]!.textContent).toContain("FALL-20261212-0009");
  });

  it("각본을 '회복'으로 바꾸면 그 값으로 보내고, 확인 창에서 취소하면 보내지 않는다", async () => {
    const server = new FakeServer()
      .on("GET", "/mock-fall-targets", targets(true, [{ deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: null }]))
      .on("POST", "/mock-falls", () =>
        json(201, { data: { incidentId: INCIDENT, displayNo: "FALL-20261212-0002", scenario: "RECOVER", status: "NOTIFYING_1ST" }, meta: { traceId: "t" } }),
      );
    await openIncidents(server);
    fireEvent.click(await screen.findByRole("radio", { name: "시뮬레이터 · TEST-S01" }));
    fireEvent.click(screen.getByRole("radio", { name: "회복" }));
    fireEvent.click(screen.getByRole("button", { name: "모의 낙상 보내기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "모의 낙상 보내기" })).getByRole("button", { name: "취소" }));
    expect(server.requests.some((r) => r.path === "/mock-falls")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "모의 낙상 보내기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "모의 낙상 보내기" })).getByRole("button", { name: "보내기" }));
    await screen.findByText("모의 낙상을 보냈습니다.");
    expect(server.requests.find((r) => r.method === "POST" && r.path === "/mock-falls")?.body).toEqual({ deviceId: SIMULATOR, scenario: "RECOVER" });
  });

  it("끝나지 않은 사건이 있는 기기는 고를 수 없고 그 사건으로 가는 링크가 있다", async () => {
    const server = new FakeServer().on(
      "GET",
      "/mock-fall-targets",
      targets(true, [
        { deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: OPEN_INCIDENT },
        { deviceId: OTHER, label: "시뮬레이터2", recipientCode: "TEST-S02", activeIncidentId: null },
      ]),
    );
    await openIncidents(server);
    await screen.findByRole("heading", { name: "모의 낙상" });
    expect(screen.queryByRole("radio", { name: "시뮬레이터 · TEST-S01" })).toBeNull();
    expect(screen.getByRole("radio", { name: "시뮬레이터2 · TEST-S02" })).toBeTruthy();
    const busy = screen.getByRole("list", { name: "고를 수 없는 기기" });
    expect(within(busy).getByText(/시뮬레이터 · TEST-S01: 끝나지 않은 사건이 있어 고를 수 없습니다/)).toBeTruthy();
    expect(within(busy).getByRole("link", { name: "그 사건 보기" }).getAttribute("href")).toBe(`/incidents?incidentId=${OPEN_INCIDENT}`);
  });

  it("보내기가 409 MOCK_FALL_INCIDENT_IN_PROGRESS이면 안내와 그 사건 링크를 보이고 목록을 다시 불러온다", async () => {
    let calls = 0;
    const server = new FakeServer()
      .on("GET", "/mock-fall-targets", () => {
        calls += 1;
        return targets(true, [{ deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: calls > 1 ? OPEN_INCIDENT : null }])();
      })
      .on("POST", "/mock-falls", () =>
        json(409, {
          error: { code: "MOCK_FALL_INCIDENT_IN_PROGRESS", message: "끝나지 않은 사건이 있어 모의 낙상을 보낼 수 없습니다.", details: { incidentId: OPEN_INCIDENT }, traceId: "t" },
        }),
      );
    await openIncidents(server);
    fireEvent.click(await screen.findByRole("radio", { name: "시뮬레이터 · TEST-S01" }));
    fireEvent.click(screen.getByRole("button", { name: "모의 낙상 보내기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "모의 낙상 보내기" })).getByRole("button", { name: "보내기" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/끝나지 않은 사건이 있어 보낼 수 없습니다/)).toBeTruthy();
    expect(within(alert).getByRole("link", { name: "그 사건 보기" }).getAttribute("href")).toBe(`/incidents?incidentId=${OPEN_INCIDENT}`);
    await screen.findByRole("list", { name: "고를 수 없는 기기" });
    expect(calls).toBe(2);
    expect((screen.getByRole("button", { name: "모의 낙상 보내기" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ["MOCK_FALL_DISABLED", 403, "이 환경에서는 모의 낙상이 꺼져 있습니다."],
    ["MOCK_FALL_DEVICE_NOT_ALLOWED", 409, "이 기기로는 모의 낙상을 보낼 수 없습니다. 기기 목록을 새로 불러왔습니다."],
  ] as const)("보내기가 %s이면 그 문구를 보인다", async (code, status, text) => {
    const server = new FakeServer()
      .on("GET", "/mock-fall-targets", targets(true, [{ deviceId: SIMULATOR, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: null }]))
      .on("POST", "/mock-falls", () => error(status, code, "서버 문구"));
    await openIncidents(server);
    fireEvent.click(await screen.findByRole("radio", { name: "시뮬레이터 · TEST-S01" }));
    fireEvent.click(screen.getByRole("button", { name: "모의 낙상 보내기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "모의 낙상 보내기" })).getByRole("button", { name: "보내기" }));
    expect(await screen.findByText(text)).toBeTruthy();
  });
});
