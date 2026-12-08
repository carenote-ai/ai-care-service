// 이슈 #138 완료 조건을 화면에서 확인합니다(mock 서버. mock은 서버와 같은 contracts 정의·조건 규칙으로 검증합니다).
import { buildVisitLogSchemaResponse } from "@ai-care/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";
import { createBodyOf, emptyDraft, todayKst, validateCreate } from "./form.js";

afterEach(cleanup);

async function login(loginId: string, harness: Harness = createHarness()) {
  const view = renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: loginId.startsWith("TEST-W") ? "대시보드" : "홈" });
  return view;
}

async function go(path: string) {
  act(() => router.navigate!(path));
}

const group = (name: string | RegExp) => screen.getByRole("radiogroup", { name });
const pick = (groupName: string | RegExp, option: string) => fireEvent.click(within(group(groupName)).getByRole("radio", { name: option }));
const typeIn = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

async function openForm(loginId = "TEST-S01") {
  const view = await login(loginId);
  await go("/cw/visit-logs/new");
  await screen.findByRole("heading", { name: "안부확인 입력" });
  await screen.findByRole("radiogroup", { name: /^제공 형태/ });
  return view;
}

/** 방문 기록의 필수 항목을 채웁니다. */
function fillVisit(recipient: string) {
  pick(/^대상자/, recipient);
  pick(/^제공 형태/, "방문");
  typeIn(/^시작 시각/, "10:00");
  typeIn(/^종료 시각/, "10:40");
  pick(/^건강 컨디션/, "양호");
  pick(/^식사/, "거름");
  pick(/^복약/, "복용");
  pick(/^정서/, "안정");
  pick(/^특이사항/, "없음");
}

const posts = (h: Harness) => h.server.requests.filter((r) => r.method === "POST" && r.path === "/visit-logs");

describe("CW-020 안부확인 입력", () => {
  it("정의(GET /visit-log-schema)에 필드를 하나 추가하면 폼에 함께 나타난다", async () => {
    // 칸 이름은 contracts 정의(zod enum)가 정하므로, 정의에 있는 칸을 응답에서 뺐다가 다시 넣어 폼이 응답만 따라 그리는지 봅니다.
    const harness = createHarness();
    harness.server.visitLogs.setSchema((base) => ({ ...base, fields: base.fields.filter((f) => f.name !== "addressConfirmed") }));
    await login("TEST-S01", harness);
    await go("/cw/visit-logs/new");
    await screen.findByRole("radiogroup", { name: /^제공 형태/ });
    expect(screen.queryByRole("radiogroup", { name: "주소가 맞습니까" })).toBeNull();

    harness.server.visitLogs.setSchema(null);
    await go("/cw");
    await go("/cw/visit-logs/new");
    const added = await screen.findByRole("radiogroup", { name: "주소가 맞습니까" });
    expect(within(added).getByRole("radio", { name: "예" })).toBeTruthy();
  });

  it("제공 형태에 따라 방문 전용·전화 전용 항목이 보이고 숨는다", async () => {
    await openForm();
    expect(screen.queryByRole("radiogroup", { name: "낙상 위험 환경" })).toBeNull();
    pick(/^제공 형태/, "방문");
    expect(screen.getByRole("radiogroup", { name: "낙상 위험 환경" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "수신 여부" })).toBeNull();
    pick(/^제공 형태/, "전화");
    expect(screen.getByRole("radiogroup", { name: "수신 여부" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "낙상 위험 환경" })).toBeNull();
    // 주소 확인은 방문·전화 모두 보입니다(계약의 `addressConfirmed`).
    expect(screen.getByRole("radiogroup", { name: "주소가 맞습니까" })).toBeTruthy();
  });

  it("메모 아래에 개인정보를 적지 않도록 안내하고 300자까지 받는다", async () => {
    await openForm();
    expect(screen.getByText("주민등록번호·전화번호 같은 개인정보를 적지 마세요.")).toBeTruthy();
    expect((screen.getByLabelText("메모") as HTMLTextAreaElement).maxLength).toBe(300);
  });

  it("'시작'·'종료' 버튼이 시각을 채우고 손으로 고칠 수 있다", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "시작" }));
    expect((screen.getByLabelText(/^시작 시각/) as HTMLInputElement).value).toMatch(/^\d{2}:\d{2}$/);
    expect(screen.getByText(/진행 중입니다/)).toBeTruthy();
    typeIn(/^시작 시각/, "09:00");
    typeIn(/^종료 시각/, "09:45");
    expect(screen.getByText("소요 시간 45분")).toBeTruthy();
  });

  it("필수 항목이 빠지면 저장하지 않고 어느 항목인지 표시한다", async () => {
    const view = await openForm();
    pick(/^대상자/, "김○○");
    pick(/^제공 형태/, "방문");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    const summary = await screen.findByText(/^확인할 항목:/);
    expect(summary.textContent).toContain("시작 시각");
    expect(summary.textContent).toContain("건강 컨디션");
    expect(within(group(/^건강 컨디션/).parentElement!).getByText("필수 항목입니다.")).toBeTruthy();
    expect(posts(view.harness)).toHaveLength(0);
  });

  it("건강 '이상'인데 메모가 없으면 메모 칸에 표시하고 저장하지 않는다", async () => {
    const view = await openForm();
    fillVisit("김○○");
    pick(/^건강 컨디션/, "이상");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("건강 '이상'이나 특이사항 '있음'이면 메모를 적어 주세요.")).toBeTruthy();
    expect(posts(view.harness)).toHaveLength(0);
  });

  it("전화 미수신이면 건강·식사·복약·정서를 비워도 저장된다", async () => {
    const view = await openForm();
    pick(/^대상자/, "김○○");
    pick(/^제공 형태/, "전화");
    typeIn(/^시작 시각/, "13:00");
    typeIn(/^종료 시각/, "13:03");
    pick(/^특이사항/, "없음");
    pick("수신 여부", "미수신");
    typeIn("미수신 횟수", "1");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("저장했습니다.")).toBeTruthy();
    const saved = view.harness.server.visitLogs.records.at(-1)!;
    expect(saved.fields).toMatchObject({ serviceType: "PHONE", callResult: "MISSED", missedCallCount: 1, health: null });
  });

  it("방문에서 고른 값은 전화로 바꾸면 보내지 않는다(서버의 NOT_FOR_SERVICE_TYPE에 걸리지 않음)", async () => {
    const view = await openForm();
    fillVisit("김○○");
    pick("낙상 위험 환경", "개선 필요");
    pick(/^제공 형태/, "전화");
    pick("수신 여부", "수신");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("저장했습니다.")).toBeTruthy();
    expect(view.harness.server.visitLogs.records.at(-1)!.fields.fallRiskEnv).toBeNull();
    // 식사 "거름"이면 끼니 수는 서버와 같은 기본값 0으로 저장됩니다.
    expect(view.harness.server.visitLogs.records.at(-1)!.fields.mealCount).toBe(0);
  });

  it("화면의 검증과 서버의 검증 결과가 같다(같은 본문을 서버에 직접 보내 비교)", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    const schema = buildVisitLogSchemaResponse();
    const today = todayKst(new Date());
    const base = { ...emptyDraft(schema, today), startTime: "10:00", endTime: "10:30", specialNote: "PRESENT" };
    const cases = [
      { ...base, serviceType: "VISIT" },
      { ...base, serviceType: "VISIT", health: "ABNORMAL", mealStatus: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
      { ...base, serviceType: "PHONE", callResult: "MISSED" },
      { ...base, serviceType: "PHONE", startTime: "25:00" },
      { ...base, serviceType: "VISIT", visitDate: "2020-01-01", health: "GOOD", mealStatus: "SKIPPED", medication: "TAKEN", emotion: "STABLE", memo: "메모" },
    ];
    const recipientId = "10000000-0000-4000-8000-000000000002";
    for (const draft of cases) {
      const screenProblems = validateCreate(schema, draft, recipientId, today);
      expect(screenProblems.length).toBeGreaterThan(0);
      const res = await harness.services.api.createVisitLog(createBodyOf(schema, draft, recipientId, null) as never).catch((e: unknown) => e);
      expect((res as { details: { fields: unknown } }).details.fields).toEqual(screenProblems);
    }
  });
});

describe("CW-021 중복 기록 선택", () => {
  async function saveDuplicate() {
    const view = await openForm();
    fillVisit("홍○○");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    const dialog = await screen.findByRole("dialog", { name: "같은 날짜의 기록이 있습니다" });
    // 기존 기록과 새 기록을 나란히 보입니다(일자, 방문·전화, 시각, 입력 경로, 주요 항목).
    const table = await within(dialog).findByRole("table", { name: "기존 기록과 새 기록" });
    const timeRow = within(table).getByRole("row", { name: /^시각/ });
    const cells = within(timeRow).getAllByRole("cell").map((c) => c.textContent);
    expect(cells).toEqual(["09:30~10:10", "10:00~10:40"]);
    expect(within(within(table).getByRole("row", { name: /^입력 경로/ })).getAllByRole("cell").map((c) => c.textContent)).toEqual(["폼", "폼"]);
    return { view, dialog };
  }

  it("같은 날짜 기록이 있으면 CW-021이 열리고 '기존 기록 유지'면 새 기록을 저장하지 않는다", async () => {
    const { view, dialog } = await saveDuplicate();
    const before = view.harness.server.visitLogs.records.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "기존 기록 유지" }));
    expect(await screen.findByText(/기존 기록을 유지했습니다/)).toBeTruthy();
    expect(view.harness.server.visitLogs.records).toHaveLength(before);
  });

  it("'새 기록으로 교체'면 기존 기록이 SUPERSEDED로 남는다", async () => {
    const { view, dialog } = await saveDuplicate();
    fireEvent.click(within(dialog).getByRole("button", { name: "새 기록으로 교체" }));
    expect(await screen.findByText(/새 기록으로 교체했습니다/)).toBeTruthy();
    const { records, seeded } = view.harness.server.visitLogs;
    const old = records.find((r) => r.id === seeded.todayVisit)!;
    expect(old.status).toBe("SUPERSEDED");
    expect(old.supersededById).toBe(records.at(-1)!.id);
  });

  it("'둘 다 유지'면 두 기록이 모두 확정으로 남는다", async () => {
    const { view, dialog } = await saveDuplicate();
    fireEvent.click(within(dialog).getByRole("button", { name: "둘 다 유지" }));
    expect(await screen.findByText("두 기록을 모두 저장했습니다.")).toBeTruthy();
    const sameDay = view.harness.server.visitLogs.records.filter(
      (r) => r.recipientId === "10000000-0000-4000-8000-000000000001" && r.status === "CONFIRMED",
    );
    expect(sameDay).toHaveLength(2);
    const sent = posts(view.harness);
    expect(sent).toHaveLength(2);
  });
});

describe("ST-050 안부확인 기록 보기", () => {
  it("작성자에게는 수정·취소 버튼이 보이고, 취소하면 지우지 않고 CANCELLED로 남는다", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    await go(`/visit-logs/${harness.server.visitLogs.seeded.todayVisit}`);
    expect(await screen.findByRole("button", { name: "수정" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    const dialog = await screen.findByRole("dialog", { name: "안부확인 취소" });
    expect(within(dialog).getByText("이 기록을 취소합니다. 보고서에 쓰이지 않습니다")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "기록 취소" }));
    expect(await screen.findByText("기록을 취소했습니다. 보고서에 쓰이지 않습니다.")).toBeTruthy();
    const log = harness.server.visitLogs.records.find((r) => r.id === harness.server.visitLogs.seeded.todayVisit)!;
    expect(log.status).toBe("CANCELLED");
    await waitFor(() => expect(screen.queryByRole("button", { name: "수정" })).toBeNull());
  });

  it("작성자가 아닌 사람에게는 수정·취소 버튼이 없다(생활지원사·사회복지사)", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    await go(`/visit-logs/${harness.server.visitLogs.seeded.crisisPhone}`);
    await screen.findByText("다른 담당자");
    expect(screen.queryByRole("button", { name: "수정" })).toBeNull();
    expect(screen.queryByRole("button", { name: "취소" })).toBeNull();
    cleanup();

    const sw = createHarness();
    await login("TEST-W01", sw);
    await go(`/visit-logs/${sw.server.visitLogs.seeded.todayVisit}`);
    await screen.findByText("다른 담당자");
    expect(screen.queryByRole("button", { name: "수정" })).toBeNull();
  });

  it("그 날짜 일일 리포트가 승인된 기록은 작성자에게도 버튼이 없다", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    await go(`/visit-logs/${harness.server.visitLogs.seeded.missedApproved}`);
    await screen.findByText("본인");
    expect(screen.queryByRole("button", { name: "수정" })).toBeNull();
  });

  it("정서 '위기 언급', 미수신 2회 이상, 음성 이상 값을 강조한다", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    await go(`/visit-logs/${harness.server.visitLogs.seeded.crisisPhone}`);
    const crisis = await screen.findByText("위기 언급");
    expect(crisis.closest("[data-alert]")).not.toBeNull();
    expect(screen.getByText("발음 어눌").closest("[data-alert]")).not.toBeNull();
    // 강조하지 않는 값
    expect(screen.getByText("수신").closest("[data-alert]")).toBeNull();
    expect(screen.getAllByText("규칙 알림")).toHaveLength(2);
    cleanup();

    const next = createHarness();
    await login("TEST-S01", next);
    await go(`/visit-logs/${next.server.visitLogs.seeded.missedApproved}`);
    expect((await screen.findByText("3회")).closest("[data-alert]")).not.toBeNull();
  });

  it("작성자가 '수정'으로 CW-020을 열어 고치면 PATCH로 저장된다", async () => {
    const harness = createHarness();
    await login("TEST-S01", harness);
    await go(`/visit-logs/${harness.server.visitLogs.seeded.todayVisit}`);
    fireEvent.click(await screen.findByRole("button", { name: "수정" }));
    await screen.findByRole("heading", { name: "안부확인 수정" });
    const memo = (await screen.findByLabelText("메모")) as HTMLTextAreaElement;
    expect(memo.value).toBe("아침 식사와 약 복용을 확인함.");
    expect((screen.getByLabelText(/^일자/) as HTMLInputElement).disabled).toBe(true);
    pick(/^정서/, "우울·고독");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("고친 내용을 저장했습니다.")).toBeTruthy();
    expect(harness.server.requests.some((r) => r.method === "PATCH")).toBe(true);
    const log = harness.server.visitLogs.records.find((r) => r.id === harness.server.visitLogs.seeded.todayVisit)!;
    expect(log.fields.emotion).toBe("DEPRESSED_LONELY");
  });
});

describe("들어가는 길", () => {
  it("생활지원사 홈의 '입력' 버튼으로 대상자를 고른 채 CW-020이 열린다", async () => {
    await login("TEST-S01");
    fireEvent.click(await screen.findByRole("button", { name: "김○○ 안부확인 입력" }));
    await screen.findByRole("heading", { name: "안부확인 입력" });
    const chosen = within(await screen.findByRole("radiogroup", { name: /^대상자/ })).getByRole("radio", { name: "김○○" }) as HTMLInputElement;
    expect(chosen.checked).toBe(true);
  });
});
