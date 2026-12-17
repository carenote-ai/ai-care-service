// 이슈 #186 완료 조건(입력 임시 저장과 연결 실패 안내, F-VLOG-06)을 화면에서 확인합니다.
// 임시 저장소는 시험용 메모리 저장소입니다. 실제 앱 셸에서는 Android Keystore 키로 암호화하는 `CareSecureStorage`입니다.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createMemorySecureStorage } from "../../offline/secureStorage.js";
import { createVisitLogDraftStore, type VisitLogDraftStore } from "../../offline/visitLogDraft.js";
import { createHarness, renderApp, router, type Harness } from "../../testing/renderApp.js";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const RETENTION_HOUR = 24;
const MEMO = "임시저장확인용메모";

function newStore(now: () => number = Date.now) {
  const storage = createMemorySecureStorage();
  return { storage, store: createVisitLogDraftStore({ storage, retentionHour: RETENTION_HOUR, now }) };
}

const group = (name: string | RegExp) => screen.getByRole("radiogroup", { name });
const pick = (groupName: string | RegExp, option: string) => fireEvent.click(within(group(groupName)).getByRole("radio", { name: option }));
const radio = (groupName: string | RegExp, option: string) => within(group(groupName)).getByRole("radio", { name: option });

async function login(harness: Harness, loginId = "TEST-S01") {
  renderApp("/", harness);
  fireEvent.change(await screen.findByLabelText("로그인 ID"), { target: { value: loginId } });
  fireEvent.change(screen.getByLabelText("비밀번호"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "로그인" }));
  await screen.findByRole("heading", { name: "홈" });
}

async function openNewForm() {
  act(() => router.navigate!("/cw/visit-logs/new"));
  await screen.findByRole("heading", { name: "안부확인 입력" });
  await screen.findByRole("radiogroup", { name: /^제공 형태/ });
}

/** 대상자·제공 형태·메모만 채웁니다(저장할 만큼은 아님). */
function fillSome() {
  fireEvent.click(screen.getByRole("button", { name: /^대상자/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "김○○ 님" }));
  pick(/^제공 형태/, "방문");
  fireEvent.change(screen.getByLabelText("메모"), { target: { value: MEMO } });
}

/** 저장까지 할 수 있게 필수 항목을 채웁니다. */
function fillAll() {
  fillSome();
  fireEvent.click(screen.getByRole("button", { name: "시작" }));
  fireEvent.change(screen.getByLabelText(/^시작 시각/), { target: { value: "10:00" } });
  fireEvent.click(screen.getByRole("button", { name: "종료" }));
  fireEvent.change(screen.getByLabelText(/^종료 시각/), { target: { value: "10:40" } });
  pick(/^건강 컨디션/, "양호");
  pick(/^식사/, "거름");
  pick(/^복약/, "복용");
  pick(/^정서/, "안정");
  pick(/^특이사항/, "없음");
}

const memoSaved = (store: VisitLogDraftStore) => waitFor(async () => expect(await store.exists()).toBe(true));

/** 앱을 닫았다 다시 엽니다. 같은 mock 서버(쿠키)와 같은 기기 저장소로 새로 그립니다. */
async function reopenApp(previous: Harness, store: VisitLogDraftStore, path = "/cw/visit-logs/new") {
  cleanup();
  const harness = createHarness({ server: previous.server, visitLogDraft: store });
  renderApp(path, harness);
  await screen.findByRole("heading", { name: "안부확인 입력" });
  return harness;
}

describe("CW-020 입력 임시 저장(F-VLOG-06)", () => {
  it("입력 중 앱을 닫았다 열면 '작성 중이던 내용이 있습니다'가 뜨고, 이어 쓰기로 그 값을 되돌린다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    await reopenApp(harness, store);
    const offer = await screen.findByText("작성 중이던 내용이 있습니다");
    expect(offer).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "이어 쓰기" }));
    await waitFor(() => expect(screen.queryByText("작성 중이던 내용이 있습니다")).toBeNull());
    expect((screen.getByLabelText("메모") as HTMLTextAreaElement).value).toBe(MEMO);
    expect(radio(/^제공 형태/, "방문").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "대상자 김○○ 님" })).toBeTruthy();
  });

  it("'지우고 새로 쓰기'를 누르면 임시 저장을 지우고 빈 폼으로 시작한다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    await reopenApp(harness, store);
    await screen.findByText("작성 중이던 내용이 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "지우고 새로 쓰기" }));
    await waitFor(async () => expect(await store.exists()).toBe(false));
    expect(screen.queryByRole("textbox", { name: "메모" })).toBeNull();
  });

  it("안내를 고르지 않고 새로 입력하면 앞 임시 저장 대신 새 내용을 저장하고, 다시 열면 새 내용으로 이어 쓴다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    const second = await reopenApp(harness, store);
    await screen.findByText("작성 중이던 내용이 있습니다");
    pick(/^제공 형태/, "전화");
    await waitFor(() => expect(screen.queryByText("작성 중이던 내용이 있습니다")).toBeNull());
    await waitFor(async () => {
      const stored = await store.load((await second.services.api.getMe()).id);
      expect(stored?.fields.serviceType).toBe("PHONE");
      expect(stored?.fields.memo ?? null).toBeNull();
    });

    await reopenApp(second, store);
    await screen.findByText("작성 중이던 내용이 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "이어 쓰기" }));
    await waitFor(() => expect(radio(/^제공 형태/, "전화").getAttribute("aria-checked")).toBe("true"));
  });

  it("폼을 열기만 하면 임시 저장하지 않는다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await store.exists()).toBe(false);
  });

  it("서버 저장에 성공하면 임시 저장을 지운다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillAll();
    await memoSaved(store);
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("저장했습니다.");
    await waitFor(async () => expect(await store.exists()).toBe(false));
  });

  it("로그아웃하면 임시 저장을 지운다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    act(() => router.navigate!("/me"));
    await screen.findByRole("heading", { name: "내 정보" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "로그아웃" }));
    expect(await screen.findByRole("button", { name: "로그인" })).toBeTruthy();
    expect(await store.exists()).toBe(false);
  });

  it("retention.draft_hour가 지난 임시 저장은 이어 쓰기를 묻지 않고 지운다", async () => {
    const clock = { now: Date.now() };
    const { store } = newStore(() => clock.now);
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    clock.now += RETENTION_HOUR * 60 * 60 * 1000;
    await reopenApp(harness, store);
    await screen.findByRole("radiogroup", { name: /^제공 형태/ });
    expect(screen.queryByText("작성 중이던 내용이 있습니다")).toBeNull();
    expect(await store.exists()).toBe(false);
  });

  it("다른 사람이 같은 폰에 로그인하면 앞 사람의 임시 저장이 보이지 않고 지워진다", async () => {
    const { store } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    cleanup();
    // 앞 사람의 쿠키가 없는 새 서버(같은 계정 목록)로 다른 사람이 로그인합니다.
    await login(createHarness({ visitLogDraft: store }), "TEST-S02");
    await waitFor(async () => expect(await store.exists()).toBe(false));
  });

  it("입력 내용을 웹뷰 저장소(localStorage·sessionStorage)에 두지 않는다", async () => {
    const { store, storage } = newStore();
    const harness = createHarness({ visitLogDraft: store });
    await login(harness);
    await openNewForm();
    fillSome();
    await memoSaved(store);

    expect(await storage.get("visitLogDraft")).toContain(MEMO);
    for (const web of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < web.length; i += 1) expect(web.getItem(web.key(i)!) ?? "").not.toContain(MEMO);
    }
  });
});

describe("CM-090 연결 실패 일반 형태(F-VLOG-06)", () => {
  function offlineHarness(store?: VisitLogDraftStore) {
    const base = createHarness();
    const offline: typeof fetch = async () => {
      throw new TypeError("offline");
    };
    return createHarness({ server: base.server, fetch: offline, visitLogDraft: store });
  }

  it("서버에 닿지 못하면 문구와 다시 시도가 보이고, 임시 저장이 있으면 '임시 저장된 내용이 있습니다'가 함께 보인다", async () => {
    const { store } = newStore();
    await store.save({ userId: "u1", visitLogId: null, recipientId: null, fields: { memo: MEMO } });
    renderApp("/", offlineHarness(store));
    expect(await screen.findByText("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "다시 시도" })).toBeTruthy();
    expect(await screen.findByText(/임시 저장된 내용이 있습니다/)).toBeTruthy();
    // 로그인 전이라 내용은 보이지 않습니다.
    expect(screen.queryByText(MEMO)).toBeNull();
  });

  it("임시 저장이 없으면 안내 없이 문구와 다시 시도만 보인다", async () => {
    const { store } = newStore();
    renderApp("/", offlineHarness(store));
    expect(await screen.findByText("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "다시 시도" })).toBeTruthy();
    expect(screen.queryByText(/임시 저장된 내용이 있습니다/)).toBeNull();
  });
});
