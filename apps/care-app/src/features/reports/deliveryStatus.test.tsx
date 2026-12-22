// 이슈 #144: 전달 현황(SW-033). 실패 사유, 재전송 버튼이 보이는 조건, 확인 창을 거친 재전송.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportDeliveryItem, ReportStatus } from "@ai-care/contracts";
import { DELIVERY_REFRESH_MS } from "./queries.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const REPORT_ID = "60000000-0000-4000-8000-000000000001";
const item = (n: number, over: Partial<ReportDeliveryItem>): ReportDeliveryItem => ({
  id: `90000000-0000-4000-8000-00000000000${n}`,
  audience: "GUARDIAN",
  channel: "APP_PUSH",
  recipientName: `보호${n}`,
  status: "DELIVERY_FAILED",
  attemptCount: 4,
  failureReason: "PUSH_REQUEST_FAILED",
  deliveredAt: null,
  readAt: null,
  hasAttachment: false,
  resendRemaining: 3,
  ...over,
});

async function open(status: ReportStatus, items: ReportDeliveryItem[], audienceLabel = "보호자") {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
  harness.server.reports.setDeliveries(REPORT_ID, status, items);
  const resend = vi.spyOn(harness.services.api, "resendReport");
  await act(() => router.navigate!(`/sw/reports/${REPORT_ID}`));
  fireEvent.click(await screen.findByRole("button", { name: "전달 현황" }));
  await screen.findByRole("heading", { name: `${audienceLabel} ${items[0]!.recipientName}` });
  return { resend, harness };
}

const card = (name: string) => screen.getByRole("heading", { name }).closest("section")!;

describe("SW-033 전달 현황", () => {
  it("실패한 전달의 사유와 재시도 횟수가 보인다", async () => {
    await open("DELIVERY_FAILED", [item(1, {})]);
    const text = card("보호자 보호1").textContent;
    expect(text).toContain("앱 알림을 보내지 못했습니다");
    expect(text).toContain("3번");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("기관 PDF를 내려받을 때 주소를 누르자마자 해제하지 않는다", async () => {
    const revoke = vi.fn();
    URL.createObjectURL = vi.fn(() => "blob:pdf");
    URL.revokeObjectURL = revoke;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const { harness } = await open("DELIVERED", [item(1, { audience: "AGENCY", channel: "EMAIL", status: "DELIVERED", failureReason: null, hasAttachment: true })], "기관");
    vi.spyOn(harness.services.api, "getDeliveryAttachment").mockResolvedValue(new Blob(["%PDF"]));
    fireEvent.click(screen.getByRole("button", { name: "보낸 PDF 내려받기" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(revoke).not.toHaveBeenCalled();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:pdf"), { timeout: 2000 });
  });

  it("DELIVERED 보고서에는 다시 보내기 버튼이 없다", async () => {
    await open("DELIVERED", [item(1, { status: "DELIVERED", failureReason: null, deliveredAt: "2026-12-07T09:00:00+09:00" })]);
    expect(screen.queryByRole("button", { name: "다시 보내기" })).toBeNull();
  });

  it("3번 다시 보낸 받는 사람의 버튼은 막힌다", async () => {
    await open("DELIVERY_FAILED", [item(1, { resendRemaining: 0 }), item(2, {})]);
    expect((within(card("보호자 보호1")).getByRole("button", { name: "다시 보내기" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card("보호자 보호2")).getByRole("button", { name: "다시 보내기" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("다시 보내기는 받는 사람과 채널을 확인한 뒤에만 보낸다", async () => {
    const { resend } = await open("DELIVERY_FAILED", [item(1, {}), item(2, { resendRemaining: 0 })]);
    fireEvent.click(within(card("보호자 보호1")).getByRole("button", { name: "다시 보내기" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("보호자 보호1 · 앱");
    expect(dialog.textContent).not.toContain("보호2");
    expect(resend).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "다시 보내기" }));
    await waitFor(() => expect(card("보호자 보호1").textContent).toContain("보내는 중"));
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("보호자 열람 시각이 없으면 아직 열람하지 않음이 보인다", async () => {
    await open("DELIVERED", [item(1, { status: "DELIVERED", failureReason: null, deliveredAt: "2026-12-07T09:00:00+09:00" })]);
    expect(card("보호자 보호1").textContent).toContain("아직 열람하지 않음");
  });

  describe("승인 직후", () => {
    async function openApproved() {
      const harness = createHarness();
      renderApp("/", harness);
      fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
      fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
      fireEvent.click(screen.getByRole("button", { name: "로그인" }));
      await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
      harness.server.reports.setDeliveries(REPORT_ID, "DELIVERED", [item(1, {})]);
      const list = vi.spyOn(harness.services.api, "listReportDeliveries");
      const pending = item(1, { status: "PENDING", failureReason: null });
      const done = item(1, { status: "DELIVERED", failureReason: null, deliveredAt: "2026-12-07T09:00:00+09:00" });
      list.mockResolvedValueOnce({ status: "DELIVERED", items: [] }).mockResolvedValueOnce({ status: "DELIVERED", items: [pending] }).mockResolvedValue({ status: "DELIVERED", items: [done] });
      await act(() => router.navigate!(`/sw/reports/${REPORT_ID}/deliveries`, { state: { approved: true } }));
      return list;
    }

    it("전달 줄이 없으면 보내는 중이 보이고, 끝나면 새로고침 없이 결과가 보이며 다시 받기를 멈춘다", async () => {
      const list = await openApproved();
      await screen.findByText("보내는 중입니다. 잠시만 기다려 주세요.");
      expect(screen.queryByText("전달 기록이 없습니다.")).toBeNull();
      await waitFor(() => expect(card("보호자 보호1").textContent).toContain("보내는 중"), { timeout: DELIVERY_REFRESH_MS * 2 });
      await waitFor(() => expect(card("보호자 보호1").textContent).toContain("전달됨"), { timeout: DELIVERY_REFRESH_MS * 2 });
      const calls = list.mock.calls.length;
      await new Promise((r) => setTimeout(r, DELIVERY_REFRESH_MS + 500));
      expect(list.mock.calls.length).toBe(calls);
    }, 20_000);

    it("승인했습니다 안내는 기록의 state를 지워 새로고침에서 다시 보이지 않는다", async () => {
      await openApproved();
      await screen.findByText("승인했습니다.");
      await waitFor(() => expect(router.location?.state).toBeNull());
    });
  });
});
