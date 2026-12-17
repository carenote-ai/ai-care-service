// 이슈 #139 완료 조건을 화면에서 확인합니다: 안부확인 목록(CW-040). 서버(`GET /visit-logs`)는 mock이고, mock은 서버와 같은 규칙(확인 전이 위, 취소됨은 상태를 고를 때만)을 따릅니다.
// 서버 쪽 권한·가림·감사 로그는 `backend/api/src/visit-logs/visit-logs.list.db.test.ts`가 실제 DB로 확인합니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";

afterEach(cleanup);

const R1 = "10000000-0000-4000-8000-000000000001"; // 홍○○
const R2 = "10000000-0000-4000-8000-000000000002"; // 김○○

async function logIn(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
}

const go = (path: string) => act(() => router.navigate!(path));
/** 줄(기록 하나로 가는 링크)들 */
const rows = () => screen.queryAllByRole("link").filter((link) => /^\/visit-logs\/[^/]+$/.test(link.getAttribute("href") ?? ""));
const chipButton = (index: number) => within(screen.getByRole("group", { name: "거르기" })).getAllByRole("button")[index]!;
const FILTER = { 대상자: 0, 기간: 1, "입력 경로": 2, 상태: 3 } as const;
const choose = (group: keyof typeof FILTER, name: string) => {
  fireEvent.click(chipButton(FILTER[group]));
  fireEvent.click(within(screen.getByRole("menu", { name: group })).getByRole("menuitemradio", { name }));
};

/** 로그인해 목록을 엽니다. `seed`로 열기 전에 기록을 더합니다. */
async function openList(seed: (harness: Harness) => void = () => {}, loginId = "TEST-S01") {
  const harness = createHarness();
  renderApp("/", harness);
  await logIn(loginId);
  await screen.findByRole("heading", { name: loginId.startsWith("TEST-W") ? "대시보드" : "홈" });
  seed(harness);
  await go("/cw/visit-logs");
  await screen.findByRole("heading", { name: "안부확인" });
  await screen.findByRole("group", { name: "거르기" });
  return harness;
}

/** TEST-S01(시연 계정)이 쓴 기록의 작성자 ID */
const owner = (harness: Harness, _loginId: string) => harness.server.visitLogs.records.find((r) => r.id === harness.server.visitLogs.seeded.todayVisit)!.careWorkerId;

describe("CW-040 안부확인 목록", () => {
  it("배정된 대상자의 기록이 줄로 보이고, 확인 필요는 없다", async () => {
    await openList();
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByRole("heading", { name: /^확인 필요/ })).toBeNull();
    // 날짜별 묶음
    expect(screen.getAllByRole("list", { name: /^안부확인 기록 / }).length).toBeGreaterThan(0);
  });

  it("확인 전 기록과 읽는 중·추출 실패 문서가 위쪽 '확인 필요'에 모인다", async () => {
    await openList((harness) => {
      harness.server.visitLogs.add({ recipientId: R1, careWorkerId: owner(harness, "TEST-S01"), status: "DRAFT", source: "PDF", fields: { visitDate: "2026-11-01", serviceType: "VISIT" } });
      harness.server.visitLogs.documentItems.push(
        { kind: "DOCUMENT", documentId: "50000000-0000-4000-8000-000000000001", recipient: { id: R1, name: "홍○○" }, status: "EXTRACTING", failReason: null, createdAt: "2026-12-01T10:00:00+09:00" },
        { kind: "DOCUMENT", documentId: "50000000-0000-4000-8000-000000000002", recipient: { id: R2, name: "김○○" }, status: "FAILED", failReason: "글자를 읽지 못했습니다.", createdAt: "2026-12-01T10:00:00+09:00" },
      );
    });
    const heading = await screen.findByRole("heading", { name: /^확인 필요/ });
    const attention = within(screen.getByRole("list", { name: "확인 필요" }));
    expect(attention.getAllByRole("listitem")).toHaveLength(3);
    expect(attention.getByText("자동 추출에 실패했습니다")).toBeTruthy();
    expect(attention.getByText("직접 입력")).toBeTruthy();
    expect(attention.getByText("내용을 읽는 중입니다")).toBeTruthy();
    expect(attention.getByText("추출 결과 확인")).toBeTruthy();
    expect(attention.getByText("글자를 읽지 못했습니다.")).toBeTruthy();
    // "확인 필요"가 "기록"보다 위에 있다
    const records = screen.getAllByRole("list", { name: /^안부확인 기록 / })[0]!;
    expect(heading.compareDocumentPosition(records) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 문서 줄은 CW-031로, 문서 번호가 없는 확인 전 기록은 ST-050으로 간다
    const hrefs = attention.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(hrefs).toContain("/cw/extractions/50000000-0000-4000-8000-000000000001");
    expect(hrefs).toContain("/cw/extractions/50000000-0000-4000-8000-000000000002");
    expect(hrefs).toHaveLength(3);
  });

  it("남이 쓴 확인 전 PDF 기록은 CW-031이 아니라 ST-050으로 간다", async () => {
    await openList((harness) => {
      const other = harness.server.visitLogs.records.find((r) => r.id === harness.server.visitLogs.seeded.crisisPhone)!.careWorkerId;
      const id = harness.server.visitLogs.add({ recipientId: R1, careWorkerId: other, status: "DRAFT", source: "PDF", fields: { visitDate: "2026-11-01", serviceType: "VISIT" } });
      harness.server.visitLogs.records.find((r) => r.id === id)!.documentId = "50000000-0000-4000-8000-000000000009";
    });
    const attention = within(await screen.findByRole("list", { name: "확인 필요" }));
    expect(attention.getByRole("link").getAttribute("href")).toMatch(/^\/visit-logs\//);
    expect(attention.getByText("보기")).toBeTruthy();
  });

  it("취소한 기록은 기본 목록에 없고 상태에서 '취소됨'을 고르면 나온다", async () => {
    await openList((harness) => {
      harness.server.visitLogs.add({ recipientId: R1, careWorkerId: owner(harness, "TEST-S01"), status: "CANCELLED", fields: { visitDate: "2026-11-02", serviceType: "VISIT" } });
    });
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByText("취소됨")).toBeNull();
    choose("상태", "취소됨");
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getAllByText("취소됨").length).toBeGreaterThan(0);
  });

  it("입력 경로·상태·대상자로 거르면 그 조건을 서버에 보내고 맞는 줄만 보인다", async () => {
    const harness = await openList((h) => {
      h.server.visitLogs.add({ recipientId: R2, careWorkerId: owner(h, "TEST-S01"), source: "PDF", fields: { visitDate: "2026-11-03", serviceType: "PHONE" } });
    });
    await waitFor(() => expect(rows()).toHaveLength(4));
    choose("입력 경로", "PDF");
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(harness.server.requests.some((r) => r.path.startsWith("/visit-logs?") && r.path.includes("source=PDF"))).toBe(true);
    choose("입력 경로", "폼 입력");
    await waitFor(() => expect(rows()).toHaveLength(3));
    choose("대상자", "홍○○ 님");
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(harness.server.requests.some((r) => r.path.includes(`recipientId=${R1}`))).toBe(true);
    choose("기간", "오늘");
    expect(harness.server.requests.some((r) => /from=\d{4}-\d{2}-\d{2}/.test(r.path))).toBe(true);
  });

  it("맞는 기록이 없으면 안내와 '거르기 지우기'가 보이고, 지우면 처음 목록으로 돌아온다", async () => {
    await openList();
    await waitFor(() => expect(rows()).toHaveLength(3));
    choose("상태", "확인 전");
    expect(await screen.findByText("조건에 맞는 기록이 없습니다")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "거르기 지우기" }));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it("20건씩 이어서 받는다", async () => {
    await openList((harness) => {
      for (let i = 0; i < 22; i++) {
        harness.server.visitLogs.add({ recipientId: R1, careWorkerId: owner(harness, "TEST-S01"), fields: { visitDate: `2026-10-${String((i % 28) + 1).padStart(2, "0")}`, serviceType: "VISIT" } });
      }
    });
    await waitFor(() => expect(rows()).toHaveLength(20));
    fireEvent.click(await screen.findByRole("button", { name: "20건 더 보기" }));
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(screen.queryByRole("button", { name: "20건 더 보기" })).toBeNull();
  });

  it("기록을 누르면 ST-050이 읽기 전용으로 열리고, 작성자에게만 수정·취소 버튼이 보인다", async () => {
    const harness = await openList();
    await waitFor(() => expect(rows()).toHaveLength(3));
    // 오늘 방문(TEST-S01 작성) → 작성자 본인이라 수정·취소가 있다
    const mine = harness.server.visitLogs.seeded.todayVisit;
    fireEvent.click(rows().find((link) => link.getAttribute("href") === `/visit-logs/${mine}`)!);
    await screen.findByRole("heading", { name: "안부확인 기록" });
    expect(await screen.findByRole("button", { name: "수정" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "취소" })).toBeTruthy();
    // 다른 사람(TEST-S02)이 쓴 기록 → 버튼이 없다
    const others = harness.server.visitLogs.seeded.crisisPhone;
    await go(`/visit-logs/${others}`);
    await screen.findByText("작성자만 고치거나 취소할 수 있습니다.");
    expect(screen.queryByRole("button", { name: "수정" })).toBeNull();
    expect(screen.queryByRole("button", { name: "취소" })).toBeNull();
  });

  it("목록에는 입력을 시작하는 버튼이 없다", async () => {
    await openList();
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByRole("button", { name: "새 기록 입력" })).toBeNull();
  });

  it("평소와 다른 요약 값만 진하게, 알림 대상 값은 빨강으로 보인다", async () => {
    await openList((harness) => {
      harness.server.visitLogs.add({
        recipientId: R1,
        careWorkerId: owner(harness, "TEST-S01"),
        fields: { visitDate: "2026-11-04", serviceType: "VISIT", startTime: "10:05", endTime: "10:35", health: "ABNORMAL", mealStatus: "SKIPPED", medication: "TAKEN" },
      });
    });
    const day = within(await screen.findByRole("list", { name: "안부확인 기록 11월 4일" }));
    expect(day.getByText(/10:05~10:35 · 30분/)).toBeTruthy();
    expect(day.getByText("이상").className).toBe("alert");
    expect(day.getByText("거름").tagName).toBe("B");
    expect(day.getByText("거름").className).toBe("");
    expect(day.queryByText("복용", { selector: "b" })).toBeNull();
  });
});
