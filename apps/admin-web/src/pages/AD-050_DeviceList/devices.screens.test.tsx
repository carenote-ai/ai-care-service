// @vitest-environment-options { "url": "https://admin.example.test" }
// 등록 QR은 https 출처에서만 만듭니다. 그래서 이 파일은 https 주소의 관리자 웹으로 돌립니다(http 주소는 `registrationOrigin.test.tsx`).
// 이슈 #94 완료 조건 가운데 화면 쪽을 흐름으로 확인합니다(`AD-042` 기기 탭, `AD-043` 기기 등록 QR, `AD-050` 기기 목록).
// 가짜 경로는 `testing/fake/devices.ts`와 `testing/fake/recipients.ts`가 `FakeServer.on`으로 등록합니다.
import { DeviceRegistrationQrPayload } from "@ai-care/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { canMakeRegistrationQr, registrationQrText, registrationServerUrl } from "../../features/devices/qrPayload";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";
import { device, installDeviceFakes, type DeviceFakeOptions } from "../../testing/fake/devices";
import { installRecipientFakes, RECIPIENT_ID } from "../../testing/fake/recipients";
import { REGISTRATION_POLL_MS } from "../AD-043_DeviceRegistrationQr/DeviceRegistrationQrDialog";

/** 관리자로 로그인된 브라우저에서 `path`를 엽니다. */
function open(path: string, options: DeviceFakeOptions = {}) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  installRecipientFakes(server);
  const state = installDeviceFakes(server, options);
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

const sent = (server: FakeServer, method: string, path: string) => server.requests.filter((r) => r.method === method && r.path === path);
const CODE_PATH = `/recipients/${RECIPIENT_ID}/device-registration-codes`;
const REGISTRATION_PATH = `/recipients/${RECIPIENT_ID}/devices/new`;

/** 창에서 위치 라벨과 표시 이름을 넣고 QR을 만듭니다. */
async function makeQr(location = "침실", label = "안방") {
  const dialog = await screen.findByRole("dialog", { name: "기기 등록 QR" });
  fireEvent.click(within(dialog).getByRole("radio", { name: location }));
  fireEvent.change(within(dialog).getByLabelText(/표시 이름/), { target: { value: label } });
  fireEvent.click(within(dialog).getByRole("button", { name: "QR 만들기" }));
  await within(dialog).findByRole("img", { name: "기기 등록 QR" });
  return dialog;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AD-050 기기 목록", () => {
  it("메뉴 '기기'로 열리고 대상자·위치·토큰 상태·등록 시각이 보인다", async () => {
    const { server } = open("/", { devices: [device(1), device(2, { location: "LIVING_ROOM", status: "REVOKED", revokedAt: "2026-12-09T02:00:00Z" })] });
    const nav = await screen.findByRole("navigation", { name: "관리자 메뉴" });
    const link = within(nav).getByRole("link", { name: "기기" });
    expect(link.getAttribute("href")).toBe("/devices");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "기기 목록", level: 1 })).toBeTruthy();
    const table = await screen.findByRole("table", { name: "등록된 기기" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["대상자", "위치", "온라인 여부", "경고", "마지막 수신", "배터리", "온도", "앱 버전", "추론 fps", "토큰 상태", "등록 시각", "데모 모드", "처리"]);
    const active = within(table).getByRole("rowheader", { name: "침실 · 가상기기01" }).closest("tr")!;
    expect(active.textContent).toContain("가상대상자01");
    expect(active.textContent).toContain("TEST-R01");
    expect(within(active).getByText("사용 중")).toBeTruthy();
    expect(within(active).getByText("2026년 12월 9일 10:30")).toBeTruthy();
    const revoked = within(table).getByRole("rowheader", { name: "거실 · 가상기기02" }).closest("tr")!;
    expect(within(revoked).getByText("폐기됨")).toBeTruthy();
    // 폐기한 기기에는 폐기 버튼이 없습니다.
    expect(within(revoked).queryByRole("button")).toBeNull();
    expect(sent(server, "GET", "/devices?limit=20")).toHaveLength(1);
  });

  it("표는 칸 안에서 줄을 바꾸지 않고, 넘치면 표를 감싼 틀이 옆으로 밀린다 (이슈 1065)", async () => {
    open("/devices", { devices: [device(1)] });
    const table = await screen.findByRole("table", { name: "등록된 기기" });
    // jsdom은 폭을 재지 않으므로, 열 너비를 내용에 맞추고 줄을 바꾸지 않게 하는 클래스와 옆으로 미는 틀이 있는지로 확인합니다.
    expect(table.classList.contains("table-auto")).toBe(true);
    expect(table.classList.contains("whitespace-nowrap")).toBe(true);
    expect(table.parentElement!.classList.contains("overflow-x-auto")).toBe(true);
  });

  it("끊긴 기기는 '주의'와 끊김 시작 시각, 마지막 신호 때의 배터리·충전 여부가 보인다 (이슈 121 완료 조건 1)", async () => {
    const offline = device(1, {
      health: {
        ...device(1).health,
        connection: "OFFLINE",
        offlineReason: "NO_HEARTBEAT",
        offlineSince: "2026-12-10T02:00:00Z",
        lastHeartbeatAt: "2026-12-10T01:57:00Z",
        lastBatteryPct: 15,
        lastIsCharging: false,
        lastTemperatureC: 31.26,
        lastActualFps: 14.96,
        appVersion: "1.2.0",
      },
    });
    open("/devices", { devices: [offline] });
    const row = (await screen.findByRole("rowheader", { name: "침실 · 가상기기01" })).closest("tr")!;
    expect(within(row).getByText("주의")).toBeTruthy();
    expect(within(row).getByText("끊김")).toBeTruthy();
    expect(within(row).getByText("2026년 12월 10일 11:00부터")).toBeTruthy();
    expect(within(row).getByText("2026년 12월 10일 10:57")).toBeTruthy();
    expect(within(row).getByText("15% · 충전 안 함")).toBeTruthy();
    expect(within(row).getByText("마지막 신호")).toBeTruthy();
    expect(within(row).getByText("31.3℃")).toBeTruthy();
    expect(within(row).getByText("15")).toBeTruthy();
    expect(within(row).getByText("1.2.0")).toBeTruthy();
  });

  it("인증 실패로 끊긴 기기는 '인증 실패'로 구분된다 (이슈 121 완료 조건 3)", async () => {
    const authFailed = device(1, { health: { ...device(1).health, offlineReason: "AUTH_FAILED", lastBatteryPct: 80, lastIsCharging: true } });
    open("/devices", { devices: [authFailed, device(2, { location: "LIVING_ROOM" })] });
    const row = (await screen.findByRole("rowheader", { name: "침실 · 가상기기01" })).closest("tr")!;
    expect(within(row).getByText("주의")).toBeTruthy();
    expect(within(row).getByText("인증 실패")).toBeTruthy();
    expect(within(row).queryByText("끊김")).toBeNull();
    expect(within(row).getByText("80% · 충전 중")).toBeTruthy();
    const other = screen.getByRole("rowheader", { name: "거실 · 가상기기02" }).closest("tr")!;
    expect(within(other).getByText("끊김")).toBeTruthy();
    expect(within(other).queryByText("인증 실패")).toBeNull();
  });

  it("온라인 기기는 '온라인'으로 보이고 경고가 있으면 경고 이름이 보인다 (이슈 121 완료 조건 2)", async () => {
    const online = device(1, {
      health: {
        ...device(1).health,
        connection: "ONLINE",
        offlineReason: null,
        lastHeartbeatAt: "2026-12-10T02:59:00Z",
        lastBatteryPct: 12,
        lastIsCharging: false,
        warnings: ["LOW_BATTERY", "TOO_DARK", "CLOCK_SKEW", "FALL_EVENT_REJECTED", "CONFIG_STALE", "APP_VERSION_BELOW_MIN"],
      },
    });
    open("/devices", { devices: [online, device(2, { location: "LIVING_ROOM" })] });
    const row = (await screen.findByRole("rowheader", { name: "침실 · 가상기기01" })).closest("tr")!;
    expect(within(row).getByText("온라인")).toBeTruthy();
    expect(within(row).queryByText("주의")).toBeNull();
    expect(within(row).queryByText("마지막 신호")).toBeNull();
    const warnings = within(row).getByRole("list", { name: "경고" });
    expect(within(warnings).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "배터리 부족",
      "감지 불가(어두움)",
      "시계 틀림",
      "낙상 기록 거부",
      "설정 오래됨",
      "최소 버전 미달",
    ]);
    // 경고가 없는 기기에는 경고 목록이 없습니다.
    const other = screen.getByRole("rowheader", { name: "거실 · 가상기기02" }).closest("tr")!;
    expect(within(other).queryByRole("list", { name: "경고" })).toBeNull();
  });

  it("'토큰 폐기'는 확인 창을 거치고, 취소하면 요청을 보내지 않는다 (완료 조건: 폐기 전 확인 창)", async () => {
    const { server, state } = open("/devices");
    const id = state.devices[0]!.id;
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 침실 · 가상기기01 토큰 폐기" }));
    const dialog = await screen.findByRole("dialog", { name: "토큰 폐기" });
    expect(within(dialog).getByText(/이 기기는 다시 등록해야 합니다/)).toBeTruthy();
    expect(sent(server, "POST", `/devices/${id}/revocation`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "토큰 폐기" })).toBeNull());
    expect(sent(server, "POST", `/devices/${id}/revocation`)).toHaveLength(0);
    expect(state.devices[0]!.status).toBe("ACTIVE");
  });

  it("확인하면 폐기하고 그 줄이 '폐기됨'으로 바뀐다", async () => {
    const { server, state } = open("/devices");
    const id = state.devices[0]!.id;
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 침실 · 가상기기01 토큰 폐기" }));
    const dialog = await screen.findByRole("dialog", { name: "토큰 폐기" });
    fireEvent.click(within(dialog).getByRole("button", { name: "토큰 폐기" }));
    expect(await screen.findByText(/기기의 토큰을 폐기했습니다/)).toBeTruthy();
    expect(sent(server, "POST", `/devices/${id}/revocation`)).toHaveLength(1);
    // 폐기 요청에는 본문이 없습니다.
    expect(sent(server, "POST", `/devices/${id}/revocation`)[0]!.body).toBeUndefined();
    const row = screen.getByRole("rowheader", { name: "침실 · 가상기기01" }).closest("tr")!;
    expect(within(row).getByText("폐기됨")).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
    // 다른 기기는 그대로입니다.
    expect(screen.getByRole("button", { name: "가상대상자01 거실 · 가상기기02 토큰 폐기" })).toBeTruthy();
  });

  it("없는 기기(404)면 알리고 목록을 새로 받는다", async () => {
    const devices = [device(1), device(2)];
    const { server } = open("/devices", { devices, missingDeviceId: devices[0]!.id });
    fireEvent.click(await screen.findByRole("button", { name: "가상대상자01 침실 · 가상기기01 토큰 폐기" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "토큰 폐기" })).getByRole("button", { name: "토큰 폐기" }));
    expect(await screen.findByText("없는 기기입니다. 목록을 새로 불러옵니다.")).toBeTruthy();
    await waitFor(() => expect(sent(server, "GET", "/devices?limit=20")).toHaveLength(2));
  });

  it("데모 모드 허용은 확인 창을 거치고, 취소하면 요청을 보내지 않는다 (이슈 162)", async () => {
    const { server, state } = open("/devices");
    const id = state.devices[0]!.id;
    const row = (await screen.findByRole("rowheader", { name: "침실 · 가상기기01" })).closest("tr")!;
    expect((within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }));
    const dialog = await screen.findByRole("dialog", { name: "데모 모드 허용" });
    expect(within(dialog).getByText(/실제 감지도 테스트로 표시됩니다/)).toBeTruthy();
    expect(within(dialog).getByText(/먼저 감지 앱 데모 모드에서 "중지"를 누른 뒤 꺼 주세요/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "데모 모드 허용" })).toBeNull());
    expect(sent(server, "PATCH", `/devices/${id}`)).toHaveLength(0);
    // 취소하면 토글도 꺼진 채입니다.
    expect((within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }) as HTMLInputElement).checked).toBe(false);
    expect(state.devices[0]!.isDemoModeAllowed).toBe(false);
  });

  it("데모 모드를 허용하면 그 칸만 보내고 토글이 켜진다. 끄기는 확인 창 없이 보낸다 (이슈 162)", async () => {
    const { server, state } = open("/devices");
    const id = state.devices[0]!.id;
    fireEvent.click(await screen.findByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "데모 모드 허용" })).getByRole("button", { name: "허용" }));
    expect(await screen.findByText(/데모 모드를 허용했습니다/)).toBeTruthy();
    expect(sent(server, "PATCH", `/devices/${id}`).map((r) => r.body)).toEqual([{ isDemoModeAllowed: true }]);
    const row = screen.getByRole("rowheader", { name: "침실 · 가상기기01" }).closest("tr")!;
    expect((within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }) as HTMLInputElement).checked).toBe(true);
    // 다른 기기는 그대로입니다.
    const other = screen.getByRole("rowheader", { name: "거실 · 가상기기02" }).closest("tr")!;
    expect((within(other).getByRole("switch", { name: "가상대상자01 거실 · 가상기기02 데모 모드" }) as HTMLInputElement).checked).toBe(false);

    fireEvent.click(within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }));
    expect(await screen.findByText(/데모 모드 허용을 껐습니다/)).toBeTruthy();
    expect(screen.getByText(/다음 설정 받기 때까지 데모 영상을 이어 넣을 수 있으니/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "데모 모드 허용" })).toBeNull();
    expect(sent(server, "PATCH", `/devices/${id}`).map((r) => r.body)).toEqual([{ isDemoModeAllowed: true }, { isDemoModeAllowed: false }]);
    expect(state.devices[0]!.isDemoModeAllowed).toBe(false);
    expect((within(row).getByRole("switch", { name: "가상대상자01 침실 · 가상기기01 데모 모드" }) as HTMLInputElement).checked).toBe(false);
  });

  it("폐기한 기기에는 데모 모드 토글이 없다 (이슈 162)", async () => {
    open("/devices", { devices: [device(1, { status: "REVOKED", revokedAt: "2026-12-09T02:00:00Z", isDemoModeAllowed: true })] });
    const row = (await screen.findByRole("rowheader", { name: "침실 · 가상기기01" })).closest("tr")!;
    expect(within(row).queryByRole("switch")).toBeNull();
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("목록이 길면 '더 보기'로 다음 쪽을 커서로 받는다", async () => {
    const { server } = open("/devices", { pageSize: 1 });
    await screen.findByRole("rowheader", { name: "침실 · 가상기기01" });
    expect(screen.queryByRole("rowheader", { name: "거실 · 가상기기02" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("rowheader", { name: "거실 · 가상기기02" })).toBeTruthy();
    expect(sent(server, "GET", "/devices?limit=20&cursor=1")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });
});

describe("AD-042 기기 탭", () => {
  it("등록된 기기의 표시 이름·위치 라벨·상태가 보인다", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=devices`, { devices: [device(1), device(2, { location: "KITCHEN", status: "REVOKED", revokedAt: "2026-12-09T02:00:00Z" })] });
    const table = await screen.findByRole("table", { name: "등록된 기기" });
    const first = within(table).getByRole("rowheader", { name: "가상기기01" }).closest("tr")!;
    expect(within(first).getByText("침실")).toBeTruthy();
    expect(within(first).getByText("사용 중")).toBeTruthy();
    // 폐기한 기기는 접혀 있습니다(#1158).
    fireEvent.click(screen.getByRole("button", { name: "폐기한 기기 1대 보기" }));
    const second = within(screen.getByRole("table", { name: "폐기한 기기" })).getByRole("rowheader", { name: "가상기기02" }).closest("tr")!;
    expect(within(second).getByText("주방")).toBeTruthy();
    expect(within(second).getByText("폐기됨")).toBeTruthy();
    // 폐기한 기기는 고치지 않습니다.
    expect(within(second).queryByRole("button")).toBeNull();
  });

  it("위치 라벨을 고치면 바뀐 항목만 보낸다", async () => {
    const { server, state } = open(`/recipients/${RECIPIENT_ID}?tab=devices`);
    const id = state.devices[0]!.id;
    fireEvent.click(await screen.findByRole("button", { name: "가상기기01 수정" }));
    const dialog = await screen.findByRole("dialog", { name: "기기 수정" });
    // 바꾼 것이 없으면 저장할 수 없습니다.
    expect((within(dialog).getByRole("button", { name: "저장" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("radio", { name: "현관" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "저장" }));
    expect(await screen.findByText("현관 · 가상기기01 기기를 고쳤습니다.")).toBeTruthy();
    expect(sent(server, "PATCH", `/devices/${id}`).map((r) => r.body)).toEqual([{ location: "ENTRANCE" }]);
    expect(within(screen.getByRole("rowheader", { name: "가상기기01" }).closest("tr")!).getByText("현관")).toBeTruthy();
  });

  it("기기가 없으면 안내가 보이고, '기기 추가'가 등록 QR 창을 연다", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=devices`, { devices: [] });
    expect(await screen.findByText("등록된 기기가 없습니다.")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "기기 추가" })[0]!);
    expect(await screen.findByRole("dialog", { name: "기기 등록 QR" })).toBeTruthy();
    // 창 아래에는 대상자 상세의 기기 탭이 그대로 있습니다.
    expect(screen.getByRole("tab", { name: "기기", hidden: true }).getAttribute("aria-selected")).toBe("true");
  });

  // 이슈 #1008: "기기 추가"(기기가 있으면 카드 위쪽, 없으면 빈 안내 안에 하나)를 눌러도 화면이 터지지 않고 등록 QR 창이 뜹니다.
  it("기기가 있을 때 위쪽 '기기 추가'가 등록 QR 창을 연다 (이슈 1008)", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=devices`, { devices: [device(1)] });
    await screen.findByRole("table", { name: "등록된 기기" });
    const buttons = screen.getAllByRole("button", { name: "기기 추가" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(await screen.findByRole("dialog", { name: "기기 등록 QR" })).toBeTruthy();
    expect(screen.queryByText("화면을 불러오지 못했습니다.")).toBeNull();
  });

  it("기기가 없을 때 '기기 추가'는 빈 안내 안에 하나만 있고 등록 QR 창을 연다 (이슈 1008)", async () => {
    open(`/recipients/${RECIPIENT_ID}?tab=devices`, { devices: [] });
    await screen.findByText("등록된 기기가 없습니다.");
    const buttons = screen.getAllByRole("button", { name: "기기 추가" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(await screen.findByRole("dialog", { name: "기기 등록 QR" })).toBeTruthy();
    expect(screen.queryByText("화면을 불러오지 못했습니다.")).toBeNull();
  });
});

describe("AD-043 기기 등록 QR", () => {
  it("위치 라벨과 표시 이름을 넣어야 QR을 만든다", async () => {
    const { server } = open(REGISTRATION_PATH);
    const dialog = await screen.findByRole("dialog", { name: "기기 등록 QR" });
    expect(within(dialog).getAllByRole("radio")).toHaveLength(5);
    for (const name of ["침실", "거실", "현관", "주방", "기타"]) expect(within(dialog).getByRole("radio", { name })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "QR 만들기" }));
    expect(await within(dialog).findByText("위치 라벨을 골라 주세요.")).toBeTruthy();
    expect(within(dialog).getByText("표시 이름을 입력해 주세요.")).toBeTruthy();
    expect(sent(server, "POST", CODE_PATH)).toHaveLength(0);
  });

  it("QR을 만들면 위치 라벨·표시 이름만 보내고, 등록 코드는 글자로 보이지도 저장되지도 않는다", async () => {
    const { server, state } = open(REGISTRATION_PATH);
    const dialog = await makeQr("거실", "  거실 창가  ");
    expect(sent(server, "POST", CODE_PATH).map((r) => r.body)).toEqual([{ location: "LIVING_ROOM", label: "거실 창가" }]);
    expect(within(dialog).getByText("거실 · 거실 창가")).toBeTruthy();
    const code = state.codes[0]!.code;
    expect(document.body.textContent).not.toContain(code);
    expect(document.body.innerHTML).not.toContain(code);
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain(code);
    // 주소(쿼리 포함)에도 코드를 싣지 않습니다.
    expect(server.requests.some((r) => r.path.includes(code))).toBe(false);
  });

  it("남은 시간은 화면 시계가 아니라 서버 시각으로 센다 (10분)", async () => {
    // 가짜 서버의 시각(`SERVER_NOW`)은 이 시험이 도는 시각과 다릅니다. 화면 시계로 세면 0초이거나 터무니없는 값이 됩니다.
    open(REGISTRATION_PATH);
    const dialog = await makeQr();
    expect(within(dialog).getByText(/^(10분 0초|9분 5\d초) 남음$/)).toBeTruthy();
  });

  it("발급 응답을 처리하는 사이 시계가 1ms 흘러도 남은 시간이 유효 시간(10분)을 넘지 않는다", async () => {
    // 시계를 읽을 때마다 1ms씩 흐르게 합니다. 시계를 두 번 읽어 남은 시간을 세면 600,001ms가 되어 "10분 1초"로 올림됩니다(느린 CI에서 가끔 실패한 원인).
    const realNow = Date.now.bind(Date);
    let reads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + reads++);
    open(REGISTRATION_PATH);
    const dialog = await makeQr();
    expect(within(dialog).getByText(/^(10분 0초|9분 5\d초) 남음$/)).toBeTruthy();
  });

  it("3초마다 상태를 물어, 기기가 등록되면 '등록 완료'로 바뀌고 QR이 사라진다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { server, state } = open(REGISTRATION_PATH);
    const dialog = await makeQr();
    const statusPath = `/device-registration-codes/${state.codes[0]!.codeId}`;
    expect(sent(server, "GET", statusPath)).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(REGISTRATION_POLL_MS));
    await waitFor(() => expect(sent(server, "GET", statusPath)).toHaveLength(1));
    // 아직 등록 전이면 QR이 그대로입니다.
    expect(within(dialog).getByRole("img", { name: "기기 등록 QR" })).toBeTruthy();
    state.registerWith(state.codes[0]!.codeId);
    await act(() => vi.advanceTimersByTimeAsync(REGISTRATION_POLL_MS));
    expect(await within(dialog).findByText("등록 완료")).toBeTruthy();
    expect(within(dialog).getByText("침실 · 안방 기기가 등록됐습니다.")).toBeTruthy();
    expect(within(dialog).queryByRole("img", { name: "기기 등록 QR" })).toBeNull();
    // 등록이 끝나면 더 묻지 않습니다.
    const calls = sent(server, "GET", statusPath).length;
    await act(() => vi.advanceTimersByTimeAsync(REGISTRATION_POLL_MS * 2));
    expect(sent(server, "GET", statusPath)).toHaveLength(calls);
    // 닫으면 기기 탭으로 돌아가고 새 기기가 목록에 있습니다.
    fireEvent.click(within(dialog).getAllByRole("button", { name: "닫기" })[0]!);
    expect(await screen.findByRole("rowheader", { name: "안방" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "기기 등록 QR" })).toBeNull();
  });

  it("시간이 지나면 만료로 바뀌어 QR이 사라지고, '새로 만들기'가 새 코드를 발급한다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { server, state } = open(REGISTRATION_PATH, { ttlMs: 2000 });
    const dialog = await makeQr();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(await within(dialog).findByText("QR이 만료됐습니다")).toBeTruthy();
    expect(within(dialog).queryByRole("img", { name: "기기 등록 QR" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "새로 만들기" }));
    expect(await within(dialog).findByRole("img", { name: "기기 등록 QR" })).toBeTruthy();
    expect(sent(server, "POST", CODE_PATH).map((r) => r.body)).toEqual([
      { location: "BEDROOM", label: "안방" },
      { location: "BEDROOM", label: "안방" },
    ]);
    expect(state.codes).toHaveLength(2);
  });

  it("서버가 만료라고 답해도 만료로 바뀐다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state } = open(REGISTRATION_PATH);
    const dialog = await makeQr();
    state.expire(state.codes[0]!.codeId);
    await act(() => vi.advanceTimersByTimeAsync(REGISTRATION_POLL_MS));
    expect(await within(dialog).findByText("QR이 만료됐습니다")).toBeTruthy();
  });
});

describe("등록 QR에 넣는 내용", () => {
  it("서버 주소와 등록 코드만 들어간다 (완료 조건: QR에 대상자 이름·주소가 없음)", () => {
    const text = registrationQrText("test-only-code", registrationServerUrl("/api/v1", "https://admin.example.test"))!;
    expect(JSON.parse(text)).toEqual({ serverUrl: "https://admin.example.test", code: "test-only-code" });
    // contracts의 QR 형식은 다른 키를 받지 않습니다(strict).
    expect(DeviceRegistrationQrPayload.safeParse(JSON.parse(text)).success).toBe(true);
  });

  it("API가 다른 출처면 그 출처를 넣고, 경로는 넣지 않는다", () => {
    expect(registrationServerUrl("https://api.example.test/api/v1", "https://admin.example.test")).toBe("https://api.example.test");
  });

  it("https 출처가 아니면 QR 글자를 만들지 않는다", () => {
    for (const origin of ["http://localhost:5173", "http://192.168.0.10:5173", "http://admin.example.test"]) {
      const serverUrl = registrationServerUrl("/api/v1", origin);
      expect(canMakeRegistrationQr(serverUrl), origin).toBe(false);
      expect(registrationQrText("test-only-code", serverUrl), origin).toBeNull();
    }
    expect(canMakeRegistrationQr("https://admin.example.test")).toBe(true);
  });
});

describe("AD-042 기기 탭 토큰 폐기 (이슈 1158)", () => {
  const TAB = `/recipients/${RECIPIENT_ID}?tab=devices`;
  const revokedDevice = device(2, { location: "LIVING_ROOM", status: "REVOKED", revokedAt: "2026-12-09T02:00:00Z" });

  async function openRevokeDialog() {
    fireEvent.click(await screen.findByRole("button", { name: "가상기기01 토큰 폐기" }));
    return screen.findByRole("dialog", { name: "토큰 폐기" });
  }

  it("확인하면 한 번 폐기하고, 그 줄은 접힌 폐기한 기기로 옮긴다", async () => {
    const { server, state } = open(TAB);
    const id = state.devices[0]!.id;
    const dialog = await openRevokeDialog();
    expect(within(dialog).getByText(/이 기기는 다시 등록해야 합니다/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "토큰 폐기" }));
    expect(await screen.findByText("침실 · 가상기기01 기기의 토큰을 폐기했습니다. 이 기기는 다시 등록해야 합니다.")).toBeTruthy();
    expect(sent(server, "POST", `/devices/${id}/revocation`)).toHaveLength(1);
    expect(within(screen.getByRole("table", { name: "등록된 기기" })).queryByRole("rowheader", { name: "가상기기01" })).toBeNull();
    expect(screen.getByRole("button", { name: "폐기한 기기 1대 보기" })).toBeTruthy();
  });

  it("취소하면 요청을 보내지 않는다", async () => {
    const { server, state } = open(TAB);
    const id = state.devices[0]!.id;
    const dialog = await openRevokeDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "토큰 폐기" })).toBeNull());
    expect(sent(server, "POST", `/devices/${id}/revocation`)).toHaveLength(0);
    expect(screen.getByRole("rowheader", { name: "가상기기01" })).toBeTruthy();
  });

  it("폐기한 기기는 접혀 있고, 펼치면 폐기 시각과 함께 버튼 없이 보인다", async () => {
    open(TAB, { devices: [device(1), revokedDevice] });
    const toggle = await screen.findByRole("button", { name: "폐기한 기기 1대 보기" });
    expect(screen.queryByRole("rowheader", { name: "가상기기02" })).toBeNull();
    fireEvent.click(toggle);
    const row = within(screen.getByRole("table", { name: "폐기한 기기" })).getByRole("rowheader", { name: "가상기기02" }).closest("tr")!;
    expect(within(row).getByText("폐기됨")).toBeTruthy();
    expect(within(row).getByText("2026년 12월 9일 11:00")).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("폐기한 기기만 있으면 빈 상태와 '기기 추가', 접기 버튼이 보인다", async () => {
    open(TAB, { devices: [revokedDevice] });
    expect(await screen.findByText("등록된 기기가 없습니다.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "기기 추가" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "폐기한 기기 1대 보기" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("403이면 확인 창에 권한 문구가 보이고 목록이 그대로다", async () => {
    const { server, state } = open(TAB);
    server.on("POST", `/devices/${state.devices[0]!.id}/revocation`, () =>
      new Response(JSON.stringify({ error: { code: "AUTH_ROLE_FORBIDDEN", message: "권한이 없습니다.", details: null, traceId: "t" } }), { status: 403, headers: { "content-type": "application/json" } }),
    );
    const dialog = await openRevokeDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "토큰 폐기" }));
    expect(await within(dialog).findByText("이 기기의 토큰을 폐기할 권한이 없습니다.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /폐기한 기기/ })).toBeNull();
    expect(state.devices[0]!.status).toBe("ACTIVE");
  });

  it("404면 알리고 목록을 새로 받는다", async () => {
    const devices = [device(1)];
    const { server } = open(TAB, { devices, missingDeviceId: devices[0]!.id });
    const dialog = await openRevokeDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "토큰 폐기" }));
    expect(await screen.findByText("없는 기기입니다. 목록을 새로 불러옵니다.")).toBeTruthy();
    expect(await screen.findByRole("rowheader", { name: "가상기기01" })).toBeTruthy();
    expect(sent(server, "GET", `/recipients/${RECIPIENT_ID}/devices?limit=100`)).toHaveLength(2);
  });
});
