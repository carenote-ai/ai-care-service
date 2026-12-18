// 이슈 #178 완료 조건(사건 보고서 반려 → 조치한 담당자의 보완 화면에서 메모 추가·입력 칸 → 보완 완료)을 화면에서 확인합니다 (mock 서버 연결).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(cleanup);

async function login(loginId: string) {
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId === "TEST-W01" ? "대시보드" : "홈" });
}

/** mock의 사건 보고서(검토 대기) */
const INCIDENT_REPORT = "60000000-0000-4000-8000-000000000005";

describe("사건 보고서 반려와 보완(이슈 178)", () => {
  it("사회복지사가 사건 보고서를 반려하면, 담당자가 타임라인에 메모를 더하고 입력 칸을 채워 보완 완료한다", async () => {
    const view = renderApp("/");
    await login("TEST-W01");
    act(() => router.navigate!(`/sw/reports/${INCIDENT_REPORT}`));
    fireEvent.click(await screen.findByRole("button", { name: "반려" }));
    const dialog = screen.getByRole("dialog", { name: "보고서 반려" });
    expect(within(dialog).getByText(/조치한 담당자에게/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("반려 사유"), { target: { value: "이송 병원을 적어 주세요." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "반려" }));
    await screen.findByText("반려했습니다.");

    cleanup();

    view.harness.cookieJar.set(null);
    renderApp("/", createHarness({ server: view.harness.server }));
    await login("TEST-S01");
    act(() => router.navigate!("/supplements"));
    fireEvent.click(await screen.findByRole("link", { name: /김○○/ }));
    expect(await screen.findByText("이송 병원을 적어 주세요.")).toBeTruthy();

    // 타임라인: 자동 기록에는 `[자동]`, 메모에는 `[입력]`이 붙습니다.
    const timeline = await screen.findByRole("list", { name: "사건 타임라인" });
    expect(within(timeline).getAllByText("[자동]").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText("메모 추가"), { target: { value: "15:40 보호자 통화, 미수신" } });
    fireEvent.click(screen.getByRole("button", { name: "메모 저장" }));
    expect(await screen.findByText("메모 · 15:40 보호자 통화, 미수신")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "사건 타임라인" })).getByText("[입력]")).toBeTruthy();
    expect((screen.getByLabelText("메모 추가") as HTMLTextAreaElement).value).toBe("");

    // 입력 칸: 비운 칸은 보내지 않습니다.
    fireEvent.change(screen.getByLabelText("이송 병원"), { target: { value: "가상병원 응급실" } });
    fireEvent.change(screen.getByLabelText("향후 계획"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "보완 완료(다시 생성 요청)" }));
    expect(await screen.findByText("보고서를 다시 만들고 있습니다.")).toBeTruthy();
    expect(view.harness.server.reports.supplements.get(INCIDENT_REPORT)).toEqual({ hospital: "가상병원 응급실" });
  });

  it("일일 리포트의 보완 완료는 입력 칸 없이 빈 본문을 보낸다", async () => {
    const view = renderApp("/");
    await login("TEST-W01");
    act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    fireEvent.click(await screen.findByRole("button", { name: "반려" }));
    const dialog = screen.getByRole("dialog", { name: "보고서 반려" });
    expect(within(dialog).getByText(/생활지원사에게/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("반려 사유"), { target: { value: "종료 시각이 비어 있습니다." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "반려" }));
    await screen.findByText("반려했습니다.");
    cleanup();

    view.harness.cookieJar.set(null);
    renderApp("/", createHarness({ server: view.harness.server }));
    await login("TEST-S01");
    act(() => router.navigate!("/supplements"));
    fireEvent.click(await screen.findByRole("link", { name: /홍○○/ }));
    await screen.findByText("종료 시각이 비어 있습니다.");
    expect(screen.queryByLabelText("이송 병원")).toBeNull();
    expect(screen.queryByRole("list", { name: "사건 타임라인" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "보완 완료(다시 생성 요청)" }));
    expect(await screen.findByText("보고서를 다시 만들고 있습니다.")).toBeTruthy();
    expect(view.harness.server.reports.supplements.has("60000000-0000-4000-8000-000000000001")).toBe(false);
  });
});
