// 이슈 #378: 사회복지사 보고서 화면(SW-030)의 종합 상태 "활동" 칸에 코드 `NO_RECORD`가 그대로 보이지 않는지 확인합니다.
// 이슈 #399: 낙상 의심 이벤트 카드는 `reportId`가 있는 사건 줄에만 "사건 보고서 보기" 링크를 둡니다.
import { INCIDENT_SCENARIOS } from "../../mocks/incidentScenarios.js";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyReportContent } from "@ai-care/contracts";
import { ApiError } from "../../api/index.js";
import { createHarness, renderApp, router } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("SW-030 종합 상태 활동 칸", () => {
  it("activity가 NO_RECORD인 일일 리포트를 열면 '기록 없음'이 보이고 NO_RECORD 글자는 화면에 없다", async () => {
    const harness = createHarness();
    renderApp("/", harness);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());

    const original = harness.services.api.getReport.bind(harness.services.api);
    vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => {
      const detail = await original(id);
      const content = detail.content as DailyReportContent | null;
      if (content === null) return detail;
      return { ...detail, content: { ...content, overallStatus: { ...content.overallStatus, activity: "NO_RECORD" } } };
    });

    await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    const heading = await screen.findByRole("heading", { name: "종합 상태" });
    const card = heading.closest("section, div")!.parentElement!;
    const label = await within(card).findByText("활동");
    expect(label.parentElement!.textContent).toContain("기록 없음");
    expect(document.body.textContent).not.toContain("NO_RECORD");
  });
});

describe("SW-030 활동 요약 카드(이슈 389)", () => {
  async function openWithPosture(postureMinutes: DailyReportContent["activity"]["postureMinutes"], baseline: DailyReportContent["activity"]["baseline"] = null) {
    const harness = createHarness();
    renderApp("/", harness);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
    const original = harness.services.api.getReport.bind(harness.services.api);
    vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => {
      const detail = await original(id);
      const content = detail.content as DailyReportContent | null;
      if (content === null) return detail;
      return { ...detail, content: { ...content, activity: { ...content.activity, postureMinutes, baseline } } };
    });
    await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    const heading = await screen.findByRole("heading", { name: "활동 요약" });
    return heading.closest("section, div")!.parentElement!;
  }

  it("postureMinutes가 null이면 네 칸 대신 '기록 없음' 한 줄이 보인다", async () => {
    const card = await openWithPosture(null);
    expect(card.textContent).toContain("기록 없음");
    expect(card.textContent).not.toContain("0분");
    expect(within(card).queryByText("서 있음")).toBeNull();
  });

  it("묶음이 있고 0분인 날은 '0분'이 네 칸에 보인다", async () => {
    const card = await openWithPosture({ standing: 0, sitting: 0, lying: 0, absent: 0 });
    expect(within(card).getByText("서 있음")).toBeTruthy();
    expect(card.textContent).not.toContain("기록 없음");
    expect(card.textContent?.match(/0분/g)).toHaveLength(4);
  });

  it("평소 대비가 있으면 칸마다 평균과 누움 배수가 보인다(이슈 189)", async () => {
    const card = await openWithPosture(
      { standing: 100, sitting: 200, lying: 300, absent: 40 },
      { days: 7, postureMinutesAvg: { standing: 110, sitting: 210, lying: 120, absent: 50.5 }, lyingRatio: 2.5 },
    );
    expect(card.textContent).toContain("300분 (평소 120분)");
    expect(card.textContent).toContain("40분 (평소 50.5분)");
    expect(card.textContent).toContain("최근 7일 평균과 비교했습니다. 누워 있던 시간은 평균의 2.5배입니다.");
    expect(card.textContent).not.toContain("비교 자료 부족");
  });

  it("평소 대비가 없으면(자료가 7일보다 적음) '비교 자료 부족'이 보인다(이슈 189)", async () => {
    const card = await openWithPosture({ standing: 1, sitting: 2, lying: 3, absent: 4 }, null);
    expect(card.textContent).toContain("평소 대비: 비교 자료 부족");
    expect(card.textContent).not.toContain("(평소");
  });

  it("옛 숫자 본문(0이 아닌 분)도 그대로 그려진다", async () => {
    const card = await openWithPosture({ standing: 192, sitting: 450, lying: 708, absent: 90 });
    expect(card.textContent).toContain("192분");
    expect(card.textContent).toContain("90분");
  });
});

const INCIDENT_REPORT_ID = "60000000-0000-4000-8000-000000000005";
const withIncident = (reportId: string | null): DailyReportContent["incidents"][number] => ({
  incidentId: "80000000-0000-4000-8000-000000000999",
  displayNo: "FALL-20261209-0099",
  type: "FALL",
  outcome: null,
  reportId,
});

async function openReportWithIncidents(incidents: DailyReportContent["incidents"]) {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());

  const original = harness.services.api.getReport.bind(harness.services.api);
  vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => {
    const detail = await original(id);
    const content = detail.content as DailyReportContent | null;
    return content === null ? detail : { ...detail, content: { ...content, incidents } };
  });

  await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
  const heading = await screen.findByRole("heading", { name: "낙상 의심 이벤트" });
  return heading.closest("section, div")!.parentElement!;
}

describe("SW-030 낙상 의심 이벤트 카드의 사건 보고서 링크", () => {
  it("reportId가 있는 사건 줄에는 '사건 보고서 보기' 링크가 있고, 그 보고서 주소로 간다", async () => {
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID)]);
    const link = await within(card).findByRole("link", { name: "사건 보고서 보기" });
    expect(link.getAttribute("href")).toBe(`/sw/reports/${INCIDENT_REPORT_ID}`);
    expect(card.textContent).toContain("낙상 의심 ·");
    // 사건 번호는 읽는 사람에게 뜻이 없어 보이지 않습니다(12/23 사용자 결정).
    expect(card.textContent).not.toContain("FALL-");
  });

  it("reportId가 null이면(사건 보고서를 아직 만들기 전) 링크 없이 사건 줄만 보인다", async () => {
    const card = await openReportWithIncidents([withIncident(null)]);
    expect(await within(card).findByText(/낙상 의심 ·/)).toBeTruthy();
    expect(within(card).queryByRole("link")).toBeNull();
    expect(card.textContent).not.toContain("사건 보고서 보기");
  });

  it("사건이 둘이고 하나만 reportId가 있으면 링크는 그 줄에만 한 개 있다", async () => {
    const other = { ...withIncident(null), incidentId: "80000000-0000-4000-8000-000000000998", displayNo: "LYING-20261209-0098", type: "LYING_LONG" as const };
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID), other]);
    const links = await within(card).findAllByRole("link", { name: "사건 보고서 보기" });
    expect(links).toHaveLength(1);
    const lineWithLink = links[0]!.closest("li")!;
    expect(lineWithLink.textContent).toContain("낙상 의심");
    expect(lineWithLink.textContent).not.toContain("장시간 누움");
  });

  it("누르면 그 보고서 화면으로 이동한다(사건 보고서 5번)", async () => {
    const card = await openReportWithIncidents([withIncident(INCIDENT_REPORT_ID)]);
    fireEvent.click(await within(card).findByRole("link", { name: "사건 보고서 보기" }));
    // mock의 5번 보고서는 사건 보고서라 사건 보고서 본문(`SW-031`)이 보인다.
    await waitFor(() => expect(screen.queryByRole("heading", { name: "낙상 의심 이벤트" })).toBeNull());
    expect(await screen.findByRole("heading", { name: "사고 경위와 조치" })).toBeTruthy();
  });
});

// 이슈 #444: 보고서끼리 이동해도(같은 라우트라 화면이 새로 만들어지지 않음) 앞 보고서의 확인 창·승인 오류가 남지 않습니다.
const reportPath = (n: number) => `/sw/reports/60000000-0000-4000-8000-00000000000${n}`;
const DAILY_KIM = 2; // 김○○ 일일 리포트(복약 누락 1건, 승인 가능)
const DAILY_LEE = 3; // 이○○ 일일 리포트(AI 생성 실패, 승인 가능)
const HONG = 1; // 홍○○ 일일 리포트(승인 오류를 내는 데 씀)
const OUTCOME_REQUIRED = "결과 분류를 먼저 입력해 주세요.";

async function loginAsSocialWorker() {
  const harness = createHarness();
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
  return harness;
}

const goTo = (path: string | number) => act(() => router.navigate!(path as string));

/** 확인 창에서 받는 곳이 보인 뒤에 누를 수 있습니다. */
async function confirmApproval() {
  const button = within(await screen.findByRole("dialog")).getByRole("button", { name: "승인하고 전달" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
}

async function approveAndSeeConflict(harness: Awaited<ReturnType<typeof loginAsSocialWorker>>) {
  harness.server.reports.rejectNextApproval("REPORT_OUTCOME_REQUIRED");
  fireEvent.click(await screen.findByRole("button", { name: "승인" }));
  await confirmApproval();
  expect(await screen.findByText(OUTCOME_REQUIRED)).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("SW-030 보고서끼리 이동할 때 화면 상태", () => {
  it("보고서 A에서 승인 오류가 보인 채 보고서 B로 이동하면 오류가 보이지 않고 B의 본문과 승인 버튼이 보인다", async () => {
    const harness = await loginAsSocialWorker();
    await goTo(reportPath(HONG));
    await approveAndSeeConflict(harness);

    await goTo(reportPath(DAILY_KIM));
    expect(await screen.findByText("복약 누락 1건")).toBeTruthy();
    expect(screen.queryByText(OUTCOME_REQUIRED)).toBeNull();
    expect(screen.queryByText("승인하지 못했습니다")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // 정상 상태는 그대로: B는 승인 대기라 승인 버튼이 있다.
    expect(screen.getByRole("button", { name: "승인" })).toBeTruthy();
  });

  it("승인 오류가 보인 보고서에서 뒤로 가기로 앞 보고서로 돌아가도 그 오류가 따라오지 않는다", async () => {
    const harness = await loginAsSocialWorker();
    await goTo(reportPath(DAILY_KIM)); // 일일 리포트에서
    await screen.findByText("복약 누락 1건");
    await goTo(reportPath(HONG));
    await approveAndSeeConflict(harness);

    await goTo(-1); // 브라우저 뒤로 가기
    expect(await screen.findByText("복약 누락 1건")).toBeTruthy();
    expect(screen.queryByText(OUTCOME_REQUIRED)).toBeNull();
    expect(screen.queryByText("승인하지 못했습니다")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "승인" })).toBeTruthy();

    // 다시 앞으로 가면 그 보고서도 새 화면이라 앞서 본 오류 없이 "승인"부터 다시 시작한다.
    await goTo(1);
    expect(await screen.findByRole("button", { name: "승인" })).toBeTruthy();
    expect(screen.queryByText(OUTCOME_REQUIRED)).toBeNull();
  });

  it("승인 확인 창이 열린 채 다른 보고서로 이동하면 확인 창이 닫혀 있고, 다시 승인 버튼을 누르면 열린다", async () => {
    const harness = await loginAsSocialWorker();
    await goTo(reportPath(DAILY_KIM));
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();

    await goTo(reportPath(DAILY_LEE));
    expect(await screen.findByText("생성 모델: 없음")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(harness.server.reports.approvals).toHaveLength(0); // 이동만으로 승인되지 않는다

    fireEvent.click(screen.getByRole("button", { name: "승인" }));
    expect(await screen.findByText("이 보고서를 승인할까요?")).toBeTruthy();
  });

  it("승인한 보고서는 이동 뒤에도 '이미 승인된 보고서'로 보이고, 다른 보고서에는 그 표시가 번지지 않는다", async () => {
    await loginAsSocialWorker();
    await goTo(reportPath(DAILY_KIM));
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    await confirmApproval();
    // 승인하면 전달 현황(SW-033)으로 갑니다. 제목 "보고서 검토"가 사라지는 것만 기다리면, 보고서를 다시 받아 제목이
    // "보고서 보기"로 바뀐 순간에 통과해 아래 이동이 승인 뒤 이동보다 먼저 일어날 수 있습니다.
    expect(await screen.findByRole("heading", { name: "전달 현황" })).toBeTruthy();

    await goTo(reportPath(DAILY_KIM));
    expect(await screen.findByText("이미 승인된 보고서입니다.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "승인" })).toBeNull();

    await goTo(reportPath(DAILY_LEE));
    expect(await screen.findByText("생성 모델: 없음")).toBeTruthy();
    expect(screen.queryByText("이미 승인된 보고서입니다.")).toBeNull();
    expect(screen.getByRole("button", { name: "승인" })).toBeTruthy();

    await goTo(-1);
    expect(await screen.findByText("이미 승인된 보고서입니다.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "승인" })).toBeNull();
  });
});

// 이슈 #188: 검토 대기 보고서의 "다시 생성"(F-RPT-10). 누르기 전에 고친 내용이 새 판에 들어가지 않는다고 알립니다.
describe("SW-030·SW-031 다시 생성", () => {
  it("일일 리포트에서 다시 생성을 누르면 안내 창이 뜨고, 확인하면 요청을 보내고 '만들고 있습니다'가 보인다", async () => {
    const harness = await loginAsSocialWorker();
    const spy = vi.spyOn(harness.services.api, "regenerateReport");
    await goTo(reportPath(DAILY_KIM));
    fireEvent.click(await screen.findByRole("button", { name: "다시 생성" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("직접 고친 내용은 새 보고서에 들어가지 않고, 변경 기록에만 남습니다.");
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "다시 생성" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("60000000-0000-4000-8000-000000000002"));
    expect(await screen.findByText("보고서 본문을 아직 만들고 있습니다.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // 생성 중인 보고서에는 다시 생성·승인 버튼이 없다.
    expect(screen.queryByRole("button", { name: "다시 생성" })).toBeNull();
    expect(screen.queryByRole("button", { name: "승인" })).toBeNull();
  });

  it("안내 창에서 취소하면 요청을 보내지 않는다", async () => {
    const harness = await loginAsSocialWorker();
    const spy = vi.spyOn(harness.services.api, "regenerateReport");
    await goTo(reportPath(DAILY_KIM));
    fireEvent.click(await screen.findByRole("button", { name: "다시 생성" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(spy).not.toHaveBeenCalled();
  });

  it("사건 보고서(SW-031)에서 결과 분류를 골라 저장하면 승인 안내가 바뀌고, 사건 기록으로 가는 버튼이 있다 (이슈 1076)", async () => {
    const harness = await loginAsSocialWorker();
    const incident = harness.server.incidents.create({ silent: true, ...INCIDENT_SCENARIOS.record });
    harness.server.reports.linkIncident(INCIDENT_REPORT_ID, incident.id);
    await goTo(`/sw/reports/${INCIDENT_REPORT_ID}`);
    expect(await screen.findByRole("button", { name: "사건 기록 보기" })).toBeTruthy();
    expect(await screen.findByText("결과 분류가 필요합니다")).toBeTruthy();
    fireEvent.click(await screen.findByRole("radio", { name: "실제 낙상" }));
    await waitFor(() => expect(harness.server.requests.some((r) => r.method === "PUT" && r.path.endsWith("/outcome"))).toBe(true));
    await waitFor(() => expect(screen.queryByText("결과 분류가 필요합니다")).toBeNull());
    // 저장한 뒤 보고서를 다시 받아 본문의 "결과 확인"이 서버 값과 맞게 됩니다.
    const reportGets = () => harness.server.requests.filter((r) => r.method === "GET" && r.path === `/reports/${INCIDENT_REPORT_ID}`).length;
    await waitFor(() => expect(reportGets()).toBeGreaterThanOrEqual(2));
    expect(screen.getByText("기관용·보호자용 미리 보기를 모두 열어야 승인할 수 있습니다")).toBeTruthy();
  });

  describe("결과 분류와 미리 보기 (이슈 1131)", () => {
    const PREVIEW_REQUIRED = "기관용·보호자용 미리 보기를 모두 열어야 승인할 수 있습니다";
    const approveDisabled = () => (screen.getByRole("button", { name: "승인" }) as HTMLButtonElement).disabled;

    /** 결과 분류가 "실제 낙상"인 사건의 보고서를 엽니다. */
    async function openClassified() {
      const harness = await loginAsSocialWorker();
      const incident = harness.server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, outcome: "REAL_FALL" });
      harness.server.reports.linkIncident(INCIDENT_REPORT_ID, incident.id);
      await goTo(`/sw/reports/${INCIDENT_REPORT_ID}`);
      expect(await screen.findByText(PREVIEW_REQUIRED)).toBeTruthy();
      const reportGets = () => harness.server.requests.filter((r) => r.method === "GET" && r.path === `/reports/${INCIDENT_REPORT_ID}`).length;
      return { harness, incident, reportGets };
    }

    async function openPreview(name: string) {
      fireEvent.click(screen.getByRole("button", { name }));
      const dialog = await screen.findByRole("dialog");
      await within(dialog).findByText(/^받는 곳:/);
      return dialog;
    }

    async function openBothPreviews() {
      for (const name of ["기관용 미리 보기", "보호자용 미리 보기"]) {
        fireEvent.click(within(await openPreview(name)).getByRole("button", { name: "닫기" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      }
    }

    it("미리 보기 둘을 연 뒤 분류를 바꾸면 승인이 꺼지고, 다시 열면 켜진다", async () => {
      await openClassified();
      await openBothPreviews();
      await waitFor(() => expect(approveDisabled()).toBe(false));

      fireEvent.click(await screen.findByRole("radio", { name: "오탐" }));
      expect(await screen.findByText(PREVIEW_REQUIRED)).toBeTruthy();
      expect(approveDisabled()).toBe(true);

      await openBothPreviews();
      await waitFor(() => expect(approveDisabled()).toBe(false));
      expect(screen.queryByText(PREVIEW_REQUIRED)).toBeNull();
    });

    it("분류가 그대로면 사건과 보고서를 다시 받아도 승인이 켜져 있다", async () => {
      const { harness, incident, reportGets } = await openClassified();
      await openBothPreviews();
      await waitFor(() => expect(approveDisabled()).toBe(false));

      const incidentGets = () => harness.server.requests.filter((r) => r.method === "GET" && r.path === `/incidents/${incident.id}`).length;
      const before = { incident: incidentGets(), report: reportGets() };
      act(() => void harness.server.incidents.update(incident.id, {}));
      await waitFor(() => expect(incidentGets()).toBeGreaterThan(before.incident));
      // 고치다 버전이 어긋나면 나오는 "새로 불러오기"로 보고서를 다시 받습니다. 버전이 같으므로 표시는 그대로입니다.
      vi.spyOn(harness.services.api, "editReport").mockRejectedValueOnce(new ApiError("REPORT_VERSION_CONFLICT", "", 409, null, null));
      fireEvent.click(screen.getByRole("button", { name: "원인 고치기" }));
      fireEvent.change(screen.getByRole("textbox", { name: "원인" }), { target: { value: "문턱에 걸림" } });
      fireEvent.click(screen.getByRole("button", { name: "저장" }));
      fireEvent.click(await screen.findByRole("button", { name: "새로 불러오기" }));
      await waitFor(() => expect(reportGets()).toBeGreaterThan(before.report));
      await waitFor(() => expect(approveDisabled()).toBe(false));
      expect(screen.queryByText(PREVIEW_REQUIRED)).toBeNull();
    });

    it("승인 확인 창이나 미리 보기가 열린 동안 다른 사람이 분류를 바꾸면 창이 닫히고 승인이 꺼진다", async () => {
      const { harness, incident } = await openClassified();
      await openBothPreviews();
      await waitFor(() => expect(approveDisabled()).toBe(false));

      fireEvent.click(screen.getByRole("button", { name: "승인" }));
      expect(await screen.findByRole("dialog")).toBeTruthy();
      act(() => void harness.server.incidents.update(incident.id, { outcome: "FALSE_ALARM" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(approveDisabled()).toBe(true);
      expect(harness.server.reports.approvals).toHaveLength(0);

      await openBothPreviews();
      await waitFor(() => expect(approveDisabled()).toBe(false));
      await openPreview("보호자용 미리 보기");
      act(() => void harness.server.incidents.update(incident.id, { outcome: "OTHER" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(await screen.findByText(PREVIEW_REQUIRED)).toBeTruthy();
      expect(approveDisabled()).toBe(true);
    });
  });

  it("사건 보고서(SW-031)에도 다시 생성 버튼이 있다", async () => {
    await loginAsSocialWorker();
    await goTo(`/sw/reports/${INCIDENT_REPORT_ID}`);
    expect(await screen.findByRole("heading", { name: "사고 경위와 조치" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "다시 생성" })).toBeTruthy();
  });
});

// 이슈 #972: "입력이 바뀜"이 켜진 일일 리포트는 다시 생성한 판만 승인합니다(F-VLOG-02 8번, 05장 SW-030).
describe("SW-030 입력이 바뀜", () => {
  const INPUT_CHANGED = 4; // 홍○○ 12/8 일일 리포트("입력이 바뀜" 켜짐)
  const GUIDE = "보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 다시 생성한 뒤 승인해 주세요.";

  it("위쪽 띠에 다시 생성 안내가 보이고 승인 버튼이 꺼진다. 다시 생성하면 요청이 간다", async () => {
    const harness = await loginAsSocialWorker();
    const spy = vi.spyOn(harness.services.api, "regenerateReport");
    await goTo(reportPath(INPUT_CHANGED));
    expect(await screen.findByText(GUIDE)).toBeTruthy();
    expect(screen.getByText("다시 생성한 뒤 승인할 수 있습니다")).toBeTruthy();
    expect((screen.getByRole("button", { name: "승인" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "다시 생성" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "다시 생성" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("60000000-0000-4000-8000-000000000004"));
    expect(await screen.findByText("보고서 본문을 아직 만들고 있습니다.")).toBeTruthy();
    expect(screen.queryByText(GUIDE)).toBeNull();
  });

  it("표시가 없던 보고서도 승인 요청이 409 REPORT_INPUT_CHANGED로 돌아오면 같은 안내가 보인다", async () => {
    const harness = await loginAsSocialWorker();
    await goTo(reportPath(DAILY_KIM));
    harness.server.reports.rejectNextApproval("REPORT_INPUT_CHANGED");
    fireEvent.click(await screen.findByRole("button", { name: "승인" }));
    await confirmApproval();
    expect(await screen.findByText("승인하지 못했습니다")).toBeTruthy();
    expect(screen.getAllByText(GUIDE).length).toBeGreaterThan(0);
  });
});

// 이슈 #1115: 검토 화면은 PC에서 본문과 근거를 두 칸으로, 모바일과 읽기 전용인 보고서 보기는 탭으로 보입니다(명세 05장 SW-030, 부록 B 381번).
describe("SW-030 본문과 근거의 배치", () => {
  async function openReport(isPc: boolean, status?: "DELIVERED") {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: isPc && query.includes("min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    const harness = createHarness();
    renderApp("/", harness);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
    const original = harness.services.api.getReport.bind(harness.services.api);
    if (status) vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => ({ ...(await original(id)), status }));
    await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    await screen.findByRole("heading", { name: "종합 상태" });
  }
  afterEach(() => vi.unstubAllGlobals());

  it("PC에서 검토하면 본문과 근거가 탭 없이 함께 보인다", async () => {
    await openReport(true);
    expect(screen.getByRole("region", { name: "본문" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "근거" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "근거" })).toBeNull();
  });

  it("모바일에서 검토하면 탭으로 보인다", async () => {
    await openReport(false);
    expect(screen.getByRole("tab", { name: "근거" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "근거" })).toBeNull();
  });

  it("검토가 끝난 보고서는 PC에서도 탭으로 보인다", async () => {
    await openReport(true, "DELIVERED");
    expect(screen.getByRole("tab", { name: "근거" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "근거" })).toBeNull();
  });
});

// 12/23 사용자 결정: 권고 사항도 다른 카드처럼 제목 줄 오른쪽에 고치기 버튼 하나만 둡니다.
describe("SW-030 권고 사항 고치기", () => {
  async function openWithTwo() {
    const harness = createHarness();
    renderApp("/", harness);
    fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: "TEST-W01" } });
    fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(screen.queryByLabelText("로그인 ID")).toBeNull());
    const original = harness.services.api.getReport.bind(harness.services.api);
    vi.spyOn(harness.services.api, "getReport").mockImplementation(async (id: string) => {
      const detail = await original(id);
      const recommendations = ["첫 권고", "둘째 권고"].map((text) => ({ text, basis: [] }));
      return { ...detail, content: { ...(detail.content as DailyReportContent), recommendations } };
    });
    const edit = vi.spyOn(harness.services.api, "editReport");
    await act(() => router.navigate!("/sw/reports/60000000-0000-4000-8000-000000000001"));
    const card = (await screen.findByRole("heading", { name: "권고 사항" })).closest("section")!;
    return { card, edit };
  }

  it("권고가 여러 건이어도 버튼은 하나이고, 바꾼 문장만 한 번에 보낸다", async () => {
    const { card, edit } = await openWithTwo();
    expect(within(card).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(card).getByRole("button", { name: "권고 사항 고치기" }));
    expect(within(card).getAllByRole("textbox")).toHaveLength(2);
    fireEvent.change(within(card).getByRole("textbox", { name: "권고 2" }), { target: { value: "고친 권고" } });
    fireEvent.click(within(card).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(edit.mock.calls[0])).toContain(JSON.stringify([{ path: "recommendations.1.text", text: "고친 권고" }]));
  });

  it("문장을 비우면 저장할 수 없고, 바꾼 것이 없으면 보내지 않고 닫는다", async () => {
    const { card, edit } = await openWithTwo();
    fireEvent.click(within(card).getByRole("button", { name: "권고 사항 고치기" }));
    const first = within(card).getByRole("textbox", { name: "권고 1" });
    fireEvent.change(first, { target: { value: " " } });
    expect((within(card).getByRole("button", { name: "저장" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(first, { target: { value: "첫 권고" } });
    fireEvent.click(within(card).getByRole("button", { name: "저장" }));
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(edit).not.toHaveBeenCalled();
  });
});
