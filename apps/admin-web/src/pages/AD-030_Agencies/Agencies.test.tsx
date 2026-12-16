// 이슈 #173 완료 조건을 화면 흐름으로 확인합니다(`AD-030` 기관). 값은 모두 가상입니다.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { FakeServer } from "../../testing/fakeServer";

const AGENCY = { id: "20000000-0000-4000-8000-0000000000aa", sido: "서울특별시", sigungu: "가상구", name: "가상복지관", reportEmail: "a@example.test", phone: "02-000-0000" };
const NEW_ID = "20000000-0000-4000-8000-0000000000bb";

function open() {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  let items = [AGENCY];
  const ok = (data: unknown, status = 200, meta: object = {}) => new Response(JSON.stringify({ data, meta: { traceId: "t", ...meta } }), { status, headers: { "content-type": "application/json" } });
  server.on("GET", "/agencies", () => ok(items, 200, { nextCursor: null }));
  server.on("POST", "/agencies", (request) => {
    const created = { id: NEW_ID, ...(request.body as Omit<typeof AGENCY, "id">) };
    items = [...items, created];
    return ok(created, 201);
  });
  server.on("PATCH", `/agencies/${AGENCY.id}`, (request) => {
    items = items.map((a) => (a.id === AGENCY.id ? { ...a, ...(request.body as object) } : a));
    return ok(items.find((a) => a.id === AGENCY.id));
  });
  render(
    <MemoryRouter initialEntries={["/agencies"]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return server;
}

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(`${label} (필수)`), { target: { value } });
const sent = (server: FakeServer, method: string) => server.requests.filter((r) => r.method === method && r.path.startsWith("/agencies"));

afterEach(cleanup);

describe("AD-030 기관", () => {
  it("메뉴에 있고, 등록하면 목록에 반영된다", async () => {
    const server = open();
    await screen.findByRole("rowheader", { name: "가상복지관" });
    expect(within(screen.getByRole("navigation", { name: "관리자 메뉴" })).getByRole("link", { name: "기관" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "기관 등록" }));
    expect(screen.getByText(/SES 샌드박스에서 검증한 주소만/)).toBeTruthy();
    fill("시·도", "서울특별시");
    fill("시·군·구", "가상구");
    fill("기관명", "가상 새 기관");
    fill("대표 이메일", "b@example.test");
    fill("대표 전화", "02-000-0001");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByRole("rowheader", { name: "가상 새 기관" })).toBeTruthy();
    expect(sent(server, "POST")).toHaveLength(1);
  });

  it("수정은 바뀐 항목만 보낸다", async () => {
    const server = open();
    fireEvent.click(await screen.findByRole("button", { name: "가상복지관 수정" }));
    fill("대표 전화", "02-111-1111");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("02-111-1111")).toBeTruthy();
    expect(sent(server, "PATCH")[0]!.body).toEqual({ phone: "02-111-1111" });
  });

  it("빈 항목이나 잘못된 이메일은 보내지 않는다", async () => {
    const server = open();
    fireEvent.click(await screen.findByRole("button", { name: "기관 등록" }));
    fill("대표 이메일", "not-email");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(screen.getByText("기관명을 입력해 주세요.")).toBeTruthy();
    expect(screen.getByText("이메일 주소 형식으로 입력해 주세요.")).toBeTruthy();
    expect(sent(server, "POST")).toHaveLength(0);
  });
});
