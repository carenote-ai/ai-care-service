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
    expect(screen.getByRole("button", { name: "대상자 고르세요" })).toBeTruthy();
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
    // 스캔본 오류에도 "직접 입력"을 함께 보입니다(부록 B 330번).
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
    const button = screen.getByRole("button", { name: "확인 완료" }) as HTMLButtonElement;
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
    fireEvent.click(screen.getByRole("button", { name: "확인 완료" }));
    expect(await screen.findByText("확정했습니다.")).toBeTruthy();
    expect(view.harness.server.documents.confirmed).toHaveLength(1);
  });

  it("'추출 결과 버리기'는 확인 창을 거쳐 확인 전 기록을 취소하고 PDF 업로드로 돌아간다([제안])", async () => {
    const view = await openReview("D01.pdf");
    fireEvent.click(screen.getByRole("button", { name: "추출 결과 버리기" }));
    const dialog = await screen.findByRole("dialog", { name: "추출 결과를 버릴까요?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "버리기" }));
    expect(await screen.findByRole("heading", { name: "PDF 업로드" })).toBeTruthy();
    expect(view.harness.server.documents.discarded).toHaveLength(1);
    expect(view.harness.server.documents.confirmed).toHaveLength(0);
  });
});
