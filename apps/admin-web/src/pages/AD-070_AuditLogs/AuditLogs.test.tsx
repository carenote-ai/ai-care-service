// 이슈 #192(`AD-070` 감사 로그) 화면 시험. 가짜 경로는 `testing/fakeServer.ts`를 고치지 않고 `FakeServer.on`으로 등록합니다.
import { AuditAction, type AuditLogListItem } from "@ai-care/contracts";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../App";
import { ROUTES } from "../../routes";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { error, FakeServer, json, TEST_PASSWORD } from "../../testing/fakeServer";

const ALICE = "00000000-0000-4000-8000-0000000000f1";
const BOB = "00000000-0000-4000-8000-0000000000f2";
const DETAIL_MARK = "DETAIL_MARK_SHOULD_NOT_SHOW";

/** 서버가 `detail` 같은 모르는 칸을 더 실어 보내도 화면에 나오지 않는지 보려고 일부러 넣습니다. */
type Row = AuditLogListItem & { detail?: unknown };

const ROWS: Row[] = [
  { id: "00000000-0000-4000-8000-000000000105", occurredAt: "2026-12-05T00:00:00Z", actorType: "SYSTEM", actorId: null, action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", targetType: "INCIDENT", targetId: "00000000-0000-4000-8000-0000000001a1", result: "SUCCESS" },
  { id: "00000000-0000-4000-8000-000000000104", occurredAt: "2026-12-04T00:00:00Z", actorType: "DEVICE", actorId: "00000000-0000-4000-8000-0000000001d1", action: "DEVICE_EVENT_TOO_OLD", targetType: "DEVICE", targetId: "00000000-0000-4000-8000-0000000001d1", result: "FAILURE", detail: { securityEvent: true, marker: DETAIL_MARK } },
  { id: "00000000-0000-4000-8000-000000000103", occurredAt: "2026-12-03T00:00:00Z", actorType: "USER", actorId: ALICE, action: "RECIPIENT_ADDRESS_VIEWED", targetType: "RECIPIENT", targetId: "00000000-0000-4000-8000-0000000001c1", result: "SUCCESS", detail: { marker: DETAIL_MARK } },
  { id: "00000000-0000-4000-8000-000000000102", occurredAt: "2026-12-02T00:00:00Z", actorType: "USER", actorId: BOB, action: "REPORT_VIEWED", targetType: "REPORT", targetId: "00000000-0000-4000-8000-0000000001b1", result: "SUCCESS" },
  { id: "00000000-0000-4000-8000-000000000101", occurredAt: "2026-12-01T00:00:00Z", actorType: "USER", actorId: ALICE, action: "REPORT_VIEWED", targetType: "REPORT", targetId: "00000000-0000-4000-8000-0000000001b1", result: "SUCCESS" },
];

/** 응답 순서 경쟁 시험용. 이 함수가 약속을 돌려주는 요청은 그 약속이 풀릴 때까지 붙잡아 둡니다. */
type Hold = (query: URLSearchParams) => Promise<void> | undefined;

/** 약속 하나와 그 약속을 푸는 함수 */
function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

/** #192 서버처럼 기간(from 이상 to 미만)·사용자(USER만)·동작으로 거르고, 최신순으로 `limit`씩 줍니다. 커서는 다음 줄의 순번입니다. */
function withAuditLogs(server: FakeServer, rows: Row[] = ROWS, hold?: Hold): FakeServer {
  return server.on("GET", "/audit-logs", async ({ url }) => {
    const q = url.searchParams;
    const held = hold?.(q);
    if (held) await held;
    const from = q.get("from");
    const to = q.get("to");
    const actorId = q.get("actorId");
    const action = q.get("action");
    const matched = rows.filter(
      (r) =>
        (!from || Date.parse(r.occurredAt) >= Date.parse(from)) &&
        (!to || Date.parse(r.occurredAt) < Date.parse(to)) &&
        (!actorId || (r.actorType === "USER" && r.actorId === actorId)) &&
        (!action || r.action === action),
    );
    const start = Number(q.get("cursor") ?? 0);
    const limit = Number(q.get("limit") ?? 20);
    const page = matched.slice(start, start + limit);
    const nextCursor = start + limit < matched.length ? String(start + limit) : null;
    return json(200, { data: page, meta: { traceId: "t", nextCursor } });
  });
}

function openPage(server: FakeServer, path: string) {
  const services = createServices(server.fetch, "/api/v1");
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={services}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
}

async function openAuditLogs(server: FakeServer) {
  openPage(server, ROUTES.auditLogs);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-A01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: TEST_PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "감사 로그", level: 1 });
}

/** 표의 데이터 행(머리 행 제외) */
async function tableRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole("table");
  return within(table).getAllByRole("row").slice(1);
}

const auditRequests = (server: FakeServer) => server.requests.filter((r) => r.path.startsWith("/audit-logs"));
const lastQuery = (server: FakeServer) => new URLSearchParams(auditRequests(server).at(-1)?.path.split("?")[1] ?? "");

afterEach(cleanup);

describe("AD-070 감사 로그 (이슈 192)", () => {
  it("메뉴에 '감사 로그'가 있고, 표(시각, 사용자, 동작, 대상, 결과)를 최신순으로 보인다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    expect(screen.getByRole("link", { name: "감사 로그" })).toBeTruthy();
    const rows = await tableRows();
    expect(rows).toHaveLength(5);
    const headers = within(screen.getByRole("table")).getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toEqual(["시각", "사용자", "동작", "대상", "결과"]);
    expect(within(rows[0]!).getByText("시스템")).toBeTruthy();
    expect(within(rows[0]!).getByText("사건 · 자동 신고의 주소 복호화")).toBeTruthy();
    expect(within(rows[1]!).getByText("실패")).toBeTruthy();
    expect(within(rows[4]!).getByText("2026년 12월 1일 09:00")).toBeTruthy();
    // 첫 요청은 필터 없이 limit 20만
    expect(Object.fromEntries(lastQuery(server))).toEqual({ limit: "20" });
  });

  it("서버가 `detail`을 더 보내도 화면에 나오지 않고, 내보내기·수정·삭제 버튼이 없다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    expect(document.body.textContent).not.toContain(DETAIL_MARK);
    expect(document.body.textContent).not.toContain("securityEvent");
    for (const name of [/내보내기/, /다운로드/, /수정/, /삭제/]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("기간 필터: 시작일 00:00(KST) 이상 종료일 다음 날 00:00 미만으로 보내고 결과가 좁혀진다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    fireEvent.change(screen.getByLabelText("시작일"), { target: { value: "2026-12-02" } });
    fireEvent.change(screen.getByLabelText("종료일"), { target: { value: "2026-12-03" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    expect(await screen.findByText("대상자 · 상세 주소 조회")).toBeTruthy();
    expect(Object.fromEntries(lastQuery(server))).toEqual({ limit: "20", from: "2026-12-02T00:00:00+09:00", to: "2026-12-04T00:00:00+09:00" });
    expect(await tableRows()).toHaveLength(2);
  });

  it("종료일이 시작일보다 앞이면 요청하지 않고 안내한다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    const before = auditRequests(server).length;
    fireEvent.change(screen.getByLabelText("시작일"), { target: { value: "2026-12-03" } });
    fireEvent.change(screen.getByLabelText("종료일"), { target: { value: "2026-12-02" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    expect(await screen.findByText("종료일은 시작일과 같거나 뒤여야 합니다.")).toBeTruthy();
    expect(auditRequests(server)).toHaveLength(before);
  });

  it("사용자 필터: 입력한 ID로 보내고 결과가 좁혀지며, 형식이 틀리면 요청하지 않는다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    const before = auditRequests(server).length;
    fireEvent.change(screen.getByLabelText("사용자 ID"), { target: { value: "가상이름" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    expect(await screen.findByText("사용자 ID 형식이 맞지 않습니다.")).toBeTruthy();
    expect(auditRequests(server)).toHaveLength(before);

    fireEvent.change(screen.getByLabelText("사용자 ID"), { target: { value: ` ${ALICE} ` } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    await screen.findByText("대상자 · 상세 주소 조회");
    expect(lastQuery(server).get("actorId")).toBe(ALICE);
    const rows = await tableRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(within(row).getByText(ALICE)).toBeTruthy();
  });

  it("표의 사용자 ID를 누르면 그 사용자로 거른다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    fireEvent.click(screen.getByRole("button", { name: `사용자 ${BOB}로 거르기` }));
    await screen.findByDisplayValue(BOB);
    expect(lastQuery(server).get("actorId")).toBe(BOB);
    expect(await tableRows()).toHaveLength(1);
  });

  it("동작 필터: 고른 동작 코드로 보내고 결과가 좁혀진다. '조건 지우기'로 전체로 돌아온다", async () => {
    const server = withAuditLogs(new FakeServer());
    await openAuditLogs(server);
    await tableRows();
    const select = screen.getByLabelText("동작") as HTMLSelectElement;
    expect(select.options).toHaveLength(AuditAction.options.length + 1); // "전체" + contracts 동작 코드
    expect(within(select).getByRole("option", { name: "관리자 · LLM 모델 별칭 변경" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "REPORT_VIEWED" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    await screen.findByText(BOB);
    expect(lastQuery(server).get("action")).toBe("REPORT_VIEWED");
    expect(await tableRows()).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "조건 지우기" }));
    await screen.findByText("시스템");
    expect(Object.fromEntries(lastQuery(server))).toEqual({ limit: "20" });
    expect(await tableRows()).toHaveLength(5);
  });

  it("'더 보기'는 같은 필터와 다음 커서로 이어 받는다", async () => {
    const many: Row[] = Array.from({ length: 25 }, (_, i) => ({
      ...ROWS[4]!,
      id: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`,
      occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 60 - i)).toISOString(),
    }));
    const server = withAuditLogs(new FakeServer(), many);
    await openAuditLogs(server);
    expect(await tableRows()).toHaveLength(20);
    fireEvent.change(screen.getByLabelText("동작"), { target: { value: "REPORT_VIEWED" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    await screen.findByRole("button", { name: "더 보기" });
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await waitFor(async () => expect(await tableRows()).toHaveLength(25));
    const query = lastQuery(server);
    expect(query.get("cursor")).toBe("20");
    expect(query.get("action")).toBe("REPORT_VIEWED");
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });

  it("서버가 403이면 권한 안내를 보이고, '홈으로'는 개요로 간다", async () => {
    const server = new FakeServer().on("GET", "/audit-logs", () => error(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다."));
    await openAuditLogs(server);
    expect(await screen.findByText("관리자 권한이 바뀌었을 수 있습니다.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    const before = auditRequests(server).length;
    fireEvent.click(screen.getByRole("button", { name: "홈으로" }));
    expect(await screen.findByRole("heading", { name: "개요", level: 1 })).toBeTruthy();
    // 같은 목록을 다시 부르지 않습니다.
    expect(auditRequests(server)).toHaveLength(before);
  });

  it("contracts에 없는 동작 코드가 한 줄 있어도 쪽 전체를 버리지 않고, 그 줄은 코드 그대로 보인다", async () => {
    const unknown = { ...ROWS[3]!, id: "00000000-0000-4000-8000-000000000106", action: "FUTURE_ACTION_CODE" } as unknown as Row;
    const server = withAuditLogs(new FakeServer(), [unknown, ...ROWS]);
    await openAuditLogs(server);
    const rows = await tableRows();
    expect(rows).toHaveLength(6);
    expect(within(rows[0]!).getByText("알 수 없는 동작")).toBeTruthy();
    expect(within(rows[0]!).getByText("FUTURE_ACTION_CODE")).toBeTruthy();
    expect(within(rows[1]!).getByText("사건 · 자동 신고의 주소 복호화")).toBeTruthy();
    // 이름이 있는 동작은 영문 코드를 같이 보이지 않습니다(#1039).
    expect(within(rows[1]!).queryByText("EMERGENCY_CALL_ADDRESS_DECRYPTED")).toBeNull();
    expect(screen.queryByText("서버 응답 형식이 맞지 않습니다.")).toBeNull();
  });

  it("동작 코드가 문자열이 아니면 형식 오류로 본다", async () => {
    const broken = { ...ROWS[3]!, action: 42 } as unknown as Row;
    const server = withAuditLogs(new FakeServer(), [broken]);
    await openAuditLogs(server);
    expect(await screen.findByText("감사 로그를 불러오지 못했습니다.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("AD-070 감사 로그 — 응답 순서 (이슈 192)", () => {
  const many: Row[] = Array.from({ length: 25 }, (_, i) => ({
    ...ROWS[4]!,
    id: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`,
    occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 60 - i)).toISOString(),
  }));
  const bobRow: Row = { ...ROWS[3]!, id: "00000000-0000-4000-8000-000000000201", occurredAt: "2026-12-02T00:00:00Z" };

  it("'더 보기'를 기다리는 동안 필터를 바꾸면, 늦게 온 '더 보기' 응답은 새 조건의 목록을 덮지 않는다", async () => {
    const more = gate();
    const server = withAuditLogs(new FakeServer(), [...many, bobRow], (q) => (q.has("cursor") ? more.wait : undefined));
    await openAuditLogs(server);
    expect(await tableRows()).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await screen.findByRole("button", { name: "불러오는 중" });

    fireEvent.change(screen.getByLabelText("사용자 ID"), { target: { value: BOB } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    await waitFor(async () => expect(await tableRows()).toHaveLength(1));

    more.release();
    await waitFor(() => expect(auditRequests(server).filter((r) => r.path.includes("cursor="))).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const rows = await tableRows();
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText(BOB)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });

  it("조건을 연달아 바꿔 먼저 보낸 요청이 나중에 와도, 마지막 조건의 목록만 보인다", async () => {
    const first = gate();
    const server = withAuditLogs(new FakeServer(), ROWS, (q) => (q.get("action") === "REPORT_VIEWED" ? first.wait : undefined));
    await openAuditLogs(server);
    await tableRows();

    fireEvent.change(screen.getByLabelText("동작"), { target: { value: "REPORT_VIEWED" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    fireEvent.change(screen.getByLabelText("동작"), { target: { value: "RECIPIENT_ADDRESS_VIEWED" } });
    fireEvent.click(screen.getByRole("button", { name: "조회" }));
    await waitFor(async () => expect(await tableRows()).toHaveLength(1));

    first.release();
    await waitFor(() => expect(auditRequests(server).filter((r) => r.path.includes("action=REPORT_VIEWED"))).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const rows = await tableRows();
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText("대상자 · 상세 주소 조회")).toBeTruthy();
  });
});
