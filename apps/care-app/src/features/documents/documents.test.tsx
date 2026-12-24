// 이슈 #157 중간발표 범위 완료 조건을 화면에서 확인합니다 (mock 서버).
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { act } from "@testing-library/react";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function openUpload() {
  const view = renderApp("/", createHarness());
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
  act(() => router.navigate!("/cw/pdf"));
  await screen.findByRole("heading", { name: "PDF 업로드" });
  // 대상자 목록을 받은 뒤에야 파일 칸이 그려집니다.
  await screen.findByLabelText("PDF 파일");
  return view;
}

async function upload(name: string, type = "application/pdf") {
  fireEvent.click(await screen.findByRole("button", { name: /^대상자/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "홍○○ 님" }));
  fireEvent.change(screen.getByLabelText("PDF 파일"), { target: { files: [new File(["%PDF-1.4"], name, { type })] } });
  fireEvent.click(screen.getByRole("button", { name: "업로드" }));
}

describe("CW-030 PDF 업로드", () => {
  it("대상자와 파일을 고르기 전에는 올릴 수 없다", async () => {
    await openUpload();
    expect((screen.getByRole("button", { name: "업로드" }) as HTMLButtonElement).disabled).toBe(true);
    // 대상자는 값이 적힌 버튼(PickField)이고, 파일은 점선 상자 안의 입력입니다.
    expect(screen.getByRole("button", { name: "대상자 선택" })).toBeTruthy();
    expect(screen.getByText("PDF만 · 5MB, 10쪽 이하")).toBeTruthy();
  });

  it("고른 파일은 이름과 크기, '변경'으로 보이고 '변경'을 누르면 다시 고를 수 있다", async () => {
    await openUpload();
    fireEvent.change(screen.getByLabelText("PDF 파일"), { target: { files: [new File(["%PDF-1.4"], "D01.pdf", { type: "application/pdf" })] } });
    expect(screen.getByText("D01.pdf")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "D01.pdf 변경" }));
    expect(screen.queryByText("D01.pdf")).toBeNull();
  });

  it("PDF가 아닌 파일을 올리면 사유가 보인다", async () => {
    const view = await openUpload();
    await upload("메모.txt", "text/plain");
    // 오류는 파일 카드 아래 한 상자에 제목(빨강)과 해결 안내 한 줄로 보입니다.
    const box = await screen.findByRole("region", { name: "업로드 상태" });
    expect(within(box).getByText("올릴 수 없는 파일입니다").className).toBe("cn-msg-title bad");
    expect(within(box).getByText("PDF 파일인지 확인하고 다른 파일을 골라 주세요.")).toBeTruthy();
    expect(view.harness.server.documents.uploads).toHaveLength(0);
  });

  it("글자가 없는 PDF는 직접 입력을 안내하는 사유가 보인다", async () => {
    await openUpload();
    await upload("scan.pdf");
    expect(await screen.findByText(/글자를 읽을 수 없는 PDF입니다/)).toBeTruthy();
    // 스캔본 오류에도 "직접 입력"을 함께 보입니다(부록 B 336번).
    expect(screen.getByRole("button", { name: "직접 입력" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "다른 파일 고르기" })).toBeTruthy();
  });

  it("올린 뒤 '읽는 중'(움직이는 막대) → 다시 확인 → 추출 결과 확인으로 CW-031이 열린다", async () => {
    const view = await openUpload();
    await upload("D01.pdf");
    expect(await screen.findByText(/내용을 읽는 중입니다/)).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "읽는 중" })).toBeTruthy();
    expect(view.harness.server.requests.filter((r) => r.method === "GET" && r.path.startsWith("/documents/"))).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
    expect(await screen.findByText("다 읽었습니다")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "추출 결과 확인" }));
    expect(await screen.findByRole("heading", { name: "추출 결과 확인" })).toBeTruthy();
  });

  it("추출 실패면 실패 문구와 원문 텍스트가 보인다", async () => {
    await openUpload();
    await upload("fail.pdf");
    fireEvent.click(await screen.findByRole("button", { name: "다시 확인" }));
    expect(await screen.findByText("자동 추출에 실패했습니다")).toBeTruthy();
    expect(screen.getByRole("button", { name: "직접 입력" })).toBeTruthy();
    expect(await screen.findByText(/대상자 번호: TEST-S01/)).toBeTruthy();
  });

  it("자동으로 상태를 다시 받지 않는다(다시 확인을 누를 때만)", async () => {
    const view = await openUpload();
    await upload("slow.pdf");
    await screen.findByText(/내용을 읽는 중입니다/);
    const gets = () => view.harness.server.requests.filter((r) => r.path.startsWith("/documents/")).length;
    await new Promise((r) => setTimeout(r, 300));
    expect(gets()).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
    await waitFor(() => expect(gets()).toBe(1));
    // 아직 읽는 중이면 "다시 확인"이 그대로 남고, 다시 눌러야 두 번째를 받습니다.
    fireEvent.click(await screen.findByRole("button", { name: "다시 확인" }));
    await waitFor(() => expect(gets()).toBe(2));
    expect(await screen.findByRole("button", { name: "추출 결과 확인" })).toBeTruthy();
  });
});

async function openReview(name: string) {
  const view = await openUpload();
  await upload(name);
  fireEvent.click(await screen.findByRole("button", { name: "다시 확인" }));
  fireEvent.click(await screen.findByRole("button", { name: "추출 결과 확인" }));
  await screen.findByRole("heading", { name: "추출 결과 확인" });
  return view;
}

describe("CW-031 추출 결과 확인", () => {
  it("누락·확인 필요 항목이 표시되고 근거 문장이 보이며, 필수가 비면 확인 완료를 누를 수 없다", async () => {
    const view = await openReview("partial.pdf");
    expect(await screen.findByText("누락 2개, 확인 필요 1개")).toBeTruthy();
    expect(screen.getAllByText("원문에 없음")).toHaveLength(2);
    expect(screen.getByText("근거: 대충 드신 듯 / 언제 드셨는지는 알 수 없음")).toBeTruthy();
    // 누락은 빨강, 확인 필요는 주황 표시입니다.
    expect(screen.getByText("확인 필요").className).toBe("cn-q-flag unsure");
    const button = (await screen.findByRole("button", { name: "확인 완료" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(view.harness.server.documents.confirmed).toHaveLength(0);
  });

  it("원문 텍스트는 접는 영역에 있다", async () => {
    await openReview("D01.pdf");
    const details = (await screen.findByText("원문 텍스트 보기")).closest("details")!;
    expect(details.open).toBe(false);
  });

  it("대상자 번호가 다르면 위쪽에 경고가 보인다", async () => {
    await openReview("mismatch.pdf");
    expect(await screen.findByText("문서의 대상자 번호가 선택한 대상자와 다릅니다.")).toBeTruthy();
  });

  it("정상 기록은 경고 없이 확인 완료로 확정되고 '확정했습니다'가 보인다", async () => {
    const view = await openReview("D01.pdf");
    expect(screen.queryByText("문서의 대상자 번호가 선택한 대상자와 다릅니다.")).toBeNull();
    expect(await screen.findByText("누락 0개, 확인 필요 0개")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "확인 완료" }));
    expect(await screen.findByText("확정했습니다.")).toBeTruthy();
    expect(view.harness.server.documents.confirmed).toHaveLength(1);
  });

  it("'추출 결과 버리기'는 확인 창을 거쳐 확인 전 기록을 취소하고 PDF 업로드로 돌아간다([제안])", async () => {
    const view = await openReview("D01.pdf");
    fireEvent.click(await screen.findByRole("button", { name: "추출 결과 버리기" }));
    const dialog = await screen.findByRole("dialog", { name: "추출 결과를 버릴까요?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "버리기" }));
    expect(await screen.findByRole("heading", { name: "PDF 업로드" })).toBeTruthy();
    expect(view.harness.server.documents.discarded).toHaveLength(1);
    expect(view.harness.server.documents.confirmed).toHaveLength(0);
  });

  it("`CW-020`과 같은 폼에 추출값이 채워져 있고, 누락은 빨강·확인 필요는 주황 칸이다", async () => {
    await openReview("partial.pdf");
    expect((await screen.findByLabelText("시작 시각")) as HTMLInputElement).toHaveProperty("value", "10:05");
    expect((screen.getByLabelText("메모") as HTMLTextAreaElement).value).toContain("약통");
    expect(document.querySelector('[data-field="startTime"]')!.className).toBe("cn-q review miss");
    expect(document.querySelector('[data-field="health"]')!.className).toBe("cn-q review miss");
    expect(document.querySelector('[data-field="mealStatus"]')!.className).toBe("cn-q review unsure");
  });

  it("누락 항목을 채우면 확인 완료를 누를 수 있고, 고친 값을 저장한 뒤 확정한다", async () => {
    const view = await openReview("partial.pdf");
    fireEvent.change(await screen.findByLabelText("종료 시각"), { target: { value: "10:45" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "건강 컨디션" })).getByRole("radio", { name: "양호" }));
    const button = screen.getByRole("button", { name: "확인 완료" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText("확정했습니다.")).toBeTruthy();
    const paths = view.harness.server.requests.map((r) => `${r.method} ${r.path}`);
    const patch = paths.findIndex((p) => p.startsWith("PATCH /visit-logs/"));
    const confirm = paths.findIndex((p) => p.startsWith("POST /visit-logs/") && p.endsWith("/confirmation"));
    expect(patch).toBeGreaterThanOrEqual(0);
    expect(confirm).toBeGreaterThan(patch);
    const saved = view.harness.server.visitLogs.records.find((r) => r.id === view.harness.server.documents.confirmed[0])!;
    expect(saved.fields).toMatchObject({ endTime: "10:45", health: "GOOD" });
  });

  it("같은 날짜의 확정 기록이 있으면 `CW-021`이 열리고 고른 값으로 확정한다", async () => {
    const view = await openReview("D01.pdf");
    const draft = view.harness.server.visitLogs.records.find((r) => r.status === "DRAFT")!;
    const existingId = view.harness.server.visitLogs.add({ recipientId: draft.recipientId, careWorkerId: draft.careWorkerId, fields: { ...draft.fields } });
    fireEvent.click(await screen.findByRole("button", { name: "확인 완료" }));
    const dialog = await screen.findByRole("dialog", { name: "같은 날짜의 기록이 있습니다" });
    expect(view.harness.server.documents.confirmed).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "새 기록으로 교체" }));
    expect(await screen.findByText(/새 기록으로 교체했습니다/)).toBeTruthy();
    expect(view.harness.server.visitLogs.records.find((r) => r.id === existingId)!.status).toBe("SUPERSEDED");
  });

  it("추출 실패면 원문 텍스트와 빈 폼이 보인다", async () => {
    const view = await openUpload();
    await upload("fail.pdf");
    fireEvent.click(await screen.findByRole("button", { name: "다시 확인" }));
    await screen.findByText("자동 추출에 실패했습니다");
    const documentId = view.harness.server.requests.map((r) => /^\/documents\/([^/]+)$/.exec(r.path)?.[1]).find(Boolean)!;
    act(() => router.navigate!(`/cw/extractions/${documentId}`));
    expect(await screen.findByText("자동 추출에 실패했습니다. 직접 입력해 주세요")).toBeTruthy();
    expect(screen.getByText(/대상자 번호: TEST-S01/)).toBeTruthy();
    expect(await screen.findByRole("radiogroup", { name: "제공 형태" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "저장" })).toBeTruthy();
  });

  it("확인 전 기록의 기록 보기 주소(목록·알림에서 옴)는 `CW-031`로 넘어간다", async () => {
    const view = await openReview("D01.pdf");
    await screen.findByRole("button", { name: "확인 완료" });
    const draft = view.harness.server.visitLogs.records.find((r) => r.status === "DRAFT")!;
    act(() => router.navigate!("/cw"));
    await screen.findByRole("heading", { name: "홈" });
    act(() => router.navigate!(`/visit-logs/${draft.id}`));
    expect(await screen.findByRole("heading", { name: "추출 결과 확인" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "확인 완료" })).toBeTruthy();
  });

  it("전화 미수신 기록은 원문에 없던 건강·식사·복약·정서가 비어 있어도 확인 완료할 수 있다", async () => {
    const view = await openReview("missed.pdf");
    const button = (await screen.findByRole("button", { name: "확인 완료" })) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByText("원문에 없음")).toBeNull();
    expect(screen.getByText("누락 0개, 확인 필요 0개")).toBeTruthy();
    fireEvent.click(button);
    expect(await screen.findByText("확정했습니다.")).toBeTruthy();
    // 고친 값이 없으면 저장(PATCH) 없이 확정만 합니다.
    expect(view.harness.server.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
  });

  it("원문에 있던 값을 지운 칸은 '원문에 없음'이 아니라 '비어 있음'으로 표시한다", async () => {
    await openReview("D01.pdf");
    fireEvent.change(await screen.findByLabelText("종료 시각"), { target: { value: "" } });
    expect(within(document.querySelector('[data-field="startTime"]') as HTMLElement).getByText("비어 있음")).toBeTruthy();
    expect(screen.queryByText("원문에 없음")).toBeNull();
  });
});

// 이슈 #1162: 홈 "추출 확인" 타일이 빈 화면 대신 확인할 추출 결과로 갑니다.
describe("CW-010 추출 확인 타일", () => {
  /** 홈 요약의 `pendingExtractions`를 서버처럼 "PDF에서 읽은 확인 전 기록" 수로 바꿔 주는 harness(mock 요약은 고정값 2건). */
  function harnessWithPendingCount() {
    const base = createHarness();
    const pending = () => base.server.visitLogs.records.filter((r) => r.status === "DRAFT" && r.source === "PDF" && r.documentId).length;
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await base.server.fetch(input, init);
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("/users/me/summary") || !response.ok) return response;
      const body = (await response.json()) as { data: Record<string, unknown> };
      return new Response(JSON.stringify({ ...body, data: { ...body.data, pendingExtractions: pending() } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    return createHarness({ server: base.server, fetch: fetchImpl });
  }

  /** 로그인해 PDF `names`를 차례로 올리고 추출을 끝낸 뒤(확인 전 기록이 생김) 홈으로 돌아옵니다. */
  async function seedAndGoHome(names: string[]) {
    const view = renderApp("/", harnessWithPendingCount());
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-S01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await screen.findByRole("heading", { name: "홈" });
    for (const name of names) {
      // 업로드 화면을 새로 열려고 홈을 거칩니다(같은 주소로 가면 앞 결과가 남음).
      act(() => router.navigate!("/cw"));
      await screen.findByRole("heading", { name: "홈" });
      act(() => router.navigate!("/cw/pdf"));
      await screen.findByLabelText("PDF 파일");
      await upload(name);
      fireEvent.click(await screen.findByRole("button", { name: "다시 확인" }));
      await screen.findByRole("button", { name: "추출 결과 확인" });
    }
    act(() => router.navigate!("/cw"));
    await screen.findByRole("heading", { name: "홈" });
    return view;
  }

  const documentIdOf = (view: ReturnType<typeof renderApp>) => view.harness.server.visitLogs.records.find((r) => r.status === "DRAFT" && r.source === "PDF")!.documentId!;

  it("1건이면 그 문서의 CW-031 폼(추출값 채움)이 열린다", async () => {
    const view = await seedAndGoHome(["D01.pdf"]);
    const tile = await screen.findByRole("link", { name: "추출 확인1건" });
    await waitFor(() => expect(tile.getAttribute("href")).toBe(`/cw/extractions/${documentIdOf(view)}`));
    fireEvent.click(tile);
    expect(await screen.findByRole("heading", { name: "추출 결과 확인" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "확인 완료" })).toBeTruthy();
    expect(screen.queryByText(/확인할 추출 결과를 고르지 않았습니다/)).toBeNull();
  });

  it("2건 이상이면 CW-040이 열리고 '확인 필요'의 줄을 누르면 그 문서의 CW-031이 열린다", async () => {
    const view = await seedAndGoHome(["D01.pdf", "D02.pdf"]);
    const tile = await screen.findByRole("link", { name: "추출 확인2건" });
    expect(tile.getAttribute("href")).toBe("/cw/visit-logs");
    fireEvent.click(tile);
    expect(await screen.findByRole("heading", { name: "안부확인" })).toBeTruthy();
    const group = await screen.findByRole("list", { name: "확인 필요" });
    const links = within(group).getAllByRole("link");
    expect(links).toHaveLength(2);
    const drafts = view.harness.server.visitLogs.records.filter((r) => r.status === "DRAFT" && r.source === "PDF").map((r) => `/cw/extractions/${r.documentId}`);
    expect(links.map((link) => link.getAttribute("href")).sort()).toEqual(drafts.sort());
    // "확인 필요"는 날짜별 기록보다 위에 있습니다.
    const lists = screen.getAllByRole("list").filter((list) => /^(확인 필요|안부확인 기록 )/.test(list.getAttribute("aria-label") ?? ""));
    expect(lists[0]).toBe(group);
    fireEvent.click(links[0]!);
    expect(await screen.findByRole("heading", { name: "추출 결과 확인" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "확인 완료" })).toBeTruthy();
  });

  it("문서를 고르지 않은 /cw/extractions로 들어오면 빈 화면이 아니라 CW-040이 열린다", async () => {
    await seedAndGoHome([]);
    act(() => router.navigate!("/cw/extractions"));
    expect(await screen.findByRole("heading", { name: "안부확인" })).toBeTruthy();
    expect(router.location!.pathname).toBe("/cw/visit-logs");
    expect(screen.queryByText(/확인할 추출 결과를 고르지 않았습니다/)).toBeNull();
    // 바꿔 보냈으므로(`replace`) 뒤로 가면 빈 화면이 아니라 홈입니다.
    act(() => router.navigate!(-1));
    expect(await screen.findByRole("heading", { name: "홈" })).toBeTruthy();
  });
});
