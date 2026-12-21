// 이슈 #119 완료 조건 가운데 `AD-042` 보호자 탭을 화면 흐름으로 확인합니다. 가짜 경로는 `testing/fake/guardians.ts`입니다.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { GUARDIAN, installGuardianFakes, invite, ISSUED_CODE } from "../../testing/fake/guardians";
import { error, FakeServer } from "../../testing/fakeServer";
import { installRecipientFakes, RECIPIENT_ID, recipientDetail } from "../../testing/fake/recipients";

function open(options: Parameters<typeof installGuardianFakes>[1] = {}, alertOn = false) {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  installRecipientFakes(server, { detail: recipientDetail({ isGuardianAlertEnabled: alertOn }) });
  installGuardianFakes(server, options);
  render(
    <MemoryRouter initialEntries={[`/recipients/${RECIPIENT_ID}?tab=guardians`]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return server;
}

const sent = (server: FakeServer, method: string, prefix = "/") => server.requests.filter((r) => r.method === method && r.path.startsWith(prefix));

afterEach(cleanup);

describe("AD-042 보호자 탭", () => {
  it("초대 코드를 만들면 코드와 만료 시각이 보이고, 목록에 대기로 더해진다. 탭을 떠나면 코드가 사라진다", async () => {
    open();
    expect(await screen.findByText("만든 초대 코드가 없습니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "초대 코드 만들기" }));
    expect(await screen.findByText(ISSUED_CODE)).toBeTruthy();
    expect(screen.getByText(/^만료 시각: .*12.*14.*12:00/)).toBeTruthy();
    expect(within(await screen.findByRole("table", { name: "초대 코드 목록" })).getByText("대기")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "배정" }));
    fireEvent.click(screen.getByRole("tab", { name: "보호자" }));
    await screen.findByRole("table", { name: "초대 코드 목록" });
    expect(screen.queryByText(ISSUED_CODE)).toBeNull();
  });

  it("연결 끊기를 누르면 대상과 결과를 보이는 확인 창이 먼저 뜨고, 취소하면 요청이 가지 않으며, 확인하면 목록에서 빠진다", async () => {
    const server = open();
    const button = { name: `${GUARDIAN.name} 연결 끊기` };
    fireEvent.click(await screen.findByRole("button", button));
    let dialog = await screen.findByRole("dialog", { name: "보호자 연결을 끊을까요?" });
    expect(within(dialog).getByText(/가상보호자01 \(자녀\)/)).toBeTruthy();
    expect(within(dialog).getByText(/이 보호자는 보고서와 알림을 볼 수 없게 됩니다/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(sent(server, "DELETE")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", button));
    dialog = await screen.findByRole("dialog", { name: "보호자 연결을 끊을까요?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "연결 끊기" }));
    expect(await screen.findByText("연결된 보호자가 없습니다.")).toBeTruthy();
    expect(sent(server, "DELETE").map((r) => r.path)).toEqual([`/guardians/${GUARDIAN.id}`]);
  });

  it("초대 코드 취소도 확인 창을 거친다. 대기 중이 아닌 코드에는 취소 버튼이 없다", async () => {
    const pending = invite(1);
    const server = open({ invites: [pending, invite(2, { status: "USED" }), invite(3, { status: "EXPIRED" }), invite(4, { status: "CANCELLED" })] });
    const table = await screen.findByRole("table", { name: "초대 코드 목록" });
    for (const label of ["대기", "사용됨", "만료", "취소됨"]) expect(within(table).getByText(label)).toBeTruthy();
    const cancels = within(table).getAllByRole("button");
    expect(cancels).toHaveLength(1);
    fireEvent.click(cancels[0]!);
    const dialog = await screen.findByRole("dialog", { name: "초대 코드를 취소할까요?" });
    expect(within(dialog).getByText(/이 코드로는 보호자가 가입할 수 없게 됩니다/)).toBeTruthy();
    expect(sent(server, "DELETE")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "코드 취소" }));
    expect(await screen.findByText("초대 코드를 취소했습니다.")).toBeTruthy();
    expect(sent(server, "DELETE").map((r) => r.path)).toEqual([`/guardian-invites/${pending.id}`]);
  });

  it("방금 만든 코드를 취소하면 보이던 코드도 사라진다", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "초대 코드 만들기" }));
    await screen.findByText(ISSUED_CODE);
    fireEvent.click(await screen.findByRole("button", { name: /만든 코드 취소$/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "코드 취소" }));
    await waitFor(() => expect(screen.queryByText(ISSUED_CODE)).toBeNull());
  });

  it("그 사이 쓴 코드를 취소하면 사유를 보이고 두 목록을 다시 받는다", async () => {
    const server = open({ invites: [invite(1)], usedMeanwhile: true });
    fireEvent.click(await screen.findByRole("button", { name: /만든 코드 취소$/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "코드 취소" }));
    expect(await screen.findByText(/이미 가입에 쓴 코드라 취소할 수 없습니다/)).toBeTruthy();
    expect(await screen.findByText("사용됨")).toBeTruthy();
    await waitFor(() => expect(sent(server, "GET", `/recipients/${RECIPIENT_ID}/guardians`)).toHaveLength(2));
  });

  it("공유 알림을 켜고 끈다", async () => {
    const server = open();
    await screen.findByRole("button", { name: `${GUARDIAN.name} 연결 끊기` }); // 보호자 목록을 받은 뒤에 켤 수 있음(이슈 478)
    fireEvent.click(screen.getByRole("button", { name: "공유 알림 켜기" }));
    expect(await screen.findByText("공유 알림을 켰습니다.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "공유 알림 끄기" }));
    expect(await screen.findByText("공유 알림을 껐습니다.")).toBeTruthy();
    expect(sent(server, "PATCH").map((r) => r.body)).toEqual([{ isGuardianAlertEnabled: true }, { isGuardianAlertEnabled: false }]);
  });
});

// 이슈 #478: 공유 알림은 연결된 보호자 계정에만 가므로 0명이면 켜지 못하게 합니다(부록 B 362번 `[제안]`).
describe("AD-042 보호자 탭 — 연결된 보호자가 없을 때의 공유 알림", () => {
  it("보호자 0명·꺼짐이면 '켜기'가 비활성이고 안내가 보인다", async () => {
    const server = open({ guardians: [] });
    expect(await screen.findByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeTruthy();
    const button = screen.getByRole("button", { name: "공유 알림 켜기" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(sent(server, "PATCH")).toHaveLength(0);
  });

  it("보호자가 1명 이상이면 '켜기'를 누를 수 있고 안내·경고가 없다", async () => {
    open();
    await screen.findByRole("button", { name: `${GUARDIAN.name} 연결 끊기` });
    expect((screen.getByRole("button", { name: "공유 알림 켜기" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeNull();
    expect(screen.queryByText("연결된 보호자가 없어 알림이 가지 않습니다.")).toBeNull();
  });

  it("보호자 0명·켜짐이면 경고가 보이고, 화면은 값을 바꾸지 않으며, '끄기'를 누를 수 있다", async () => {
    const server = open({ guardians: [] }, true);
    expect(await screen.findByText("연결된 보호자가 없어 알림이 가지 않습니다.")).toBeTruthy();
    expect(sent(server, "PATCH")).toHaveLength(0);
    const off = screen.getByRole("button", { name: "공유 알림 끄기" }) as HTMLButtonElement;
    expect(off.disabled).toBe(false);
    fireEvent.click(off);
    expect(await screen.findByText("공유 알림을 껐습니다.")).toBeTruthy();
    expect(sent(server, "PATCH").map((r) => r.body)).toEqual([{ isGuardianAlertEnabled: false }]);
    // 꺼진 뒤에는 0명이라 다시 켤 수 없습니다.
    expect((screen.getByRole("button", { name: "공유 알림 켜기" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("보호자 목록을 못 불러오면 '켜기'는 비활성, 켜져 있으면 '끄기'는 그대로 누를 수 있다", async () => {
    const failGuardians = (server: ReturnType<typeof open>) => server.on("GET", `/recipients/${RECIPIENT_ID}/guardians`, () => error(500, "INTERNAL_ERROR", "오류"));
    const off = open({}, false);
    failGuardians(off);
    fireEvent.click(await screen.findByRole("tab", { name: "배정" }));
    fireEvent.click(screen.getByRole("tab", { name: "보호자" }));
    expect(await screen.findByText("보호자 목록을 불러오지 못했습니다.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "공유 알림 켜기" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    const on = open({}, true);
    failGuardians(on);
    fireEvent.click(await screen.findByRole("tab", { name: "배정" }));
    fireEvent.click(screen.getByRole("tab", { name: "보호자" }));
    expect(await screen.findByText("보호자 목록을 불러오지 못했습니다.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "공유 알림 끄기" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("연결된 보호자가 없어 알림이 가지 않습니다.")).toBeNull();
  });

  it("보호자 목록을 불러오는 동안 '켜기'는 비활성이다", async () => {
    const server = open();
    // 응답이 오지 않는 목록으로 바꾼 뒤 탭을 다시 엽니다.
    server.on("GET", `/recipients/${RECIPIENT_ID}/guardians`, () => new Promise<Response>(() => {}));
    fireEvent.click(await screen.findByRole("tab", { name: "배정" }));
    fireEvent.click(screen.getByRole("tab", { name: "보호자" }));
    const button = (await screen.findByRole("button", { name: "공유 알림 켜기" })) as HTMLButtonElement;
    expect(screen.queryByRole("button", { name: `${GUARDIAN.name} 연결 끊기` })).toBeNull();
    expect(button.disabled).toBe(true);
    expect(screen.queryByText("보호자 계정을 연결한 뒤 켤 수 있습니다.")).toBeNull();
  });
});
