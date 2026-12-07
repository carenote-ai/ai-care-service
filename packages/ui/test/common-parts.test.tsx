// #83 할 일 7: 공통 화면 부품(목록 세 상태, 403 안내, 확인 창, 상태 배지, KST 표시).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppFrame,
  ConfirmDialog,
  ForbiddenNotice,
  ListState,
  PasswordInput,
  StatusBadge,
  TabBar,
  formatKstDate,
  formatKstDateTime,
  formatKstTime,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  document.documentElement.className = "";
});

describe("ListState: 목록 세 상태", () => {
  it("불러오는 중", () => {
    render(<ListState state="loading" />);
    const el = screen.getByRole("status");
    expect(el.getAttribute("aria-busy")).toBe("true");
    expect(el.textContent).toContain("불러오는 중");
  });

  it("항목 없음: 문구와 다음에 할 일 버튼", () => {
    render(<ListState state="empty" emptyMessage="배정된 대상자가 없습니다." emptyAction={<button type="button">관리자에게 문의</button>} />);
    expect(screen.getByText("배정된 대상자가 없습니다.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "관리자에게 문의" })).toBeTruthy();
  });

  it("불러오지 못함: 다시 시도를 누르면 onRetry", () => {
    const onRetry = vi.fn();
    render(<ListState state="error" onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("불러오지 못했습니다");
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("onRetry가 없으면 다시 시도 버튼이 없다", () => {
    render(<ListState state="error" />);
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
  });
});

describe("ForbiddenNotice: 403 안내", () => {
  it("문구와 홈으로 버튼", () => {
    const onHome = vi.fn();
    render(<ForbiddenNotice onHome={onHome} />);
    expect(screen.getByText("이 내용을 볼 수 없습니다")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "홈으로" }));
    expect(onHome).toHaveBeenCalledTimes(1);
  });
});

describe("ConfirmDialog: 확인 창", () => {
  it("열려 있으면 제목·내용·두 버튼을 보이고, 닫혀 있으면 아무것도 그리지 않는다", () => {
    const { rerender } = render(
      <ConfirmDialog open={false} title="로그아웃" confirmLabel="로그아웃" onConfirm={() => {}} onCancel={() => {}}>
        긴급 알림을 받을 수 없습니다
      </ConfirmDialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(
      <ConfirmDialog open title="로그아웃" confirmLabel="로그아웃" onConfirm={() => {}} onCancel={() => {}}>
        긴급 알림을 받을 수 없습니다
      </ConfirmDialog>,
    );
    expect(screen.getByRole("dialog", { name: "로그아웃" })).toBeTruthy();
    expect(screen.getByText("긴급 알림을 받을 수 없습니다")).toBeTruthy();
    expect(screen.getByRole("button", { name: "취소" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeTruthy();
  });

  it("확인·취소·Esc가 각각 알맞은 함수를 부른다", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ConfirmDialog open title="제목" confirmLabel="확인함" onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: "확인함" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("busy이면 Esc로 닫히지 않는다", () => {
    const onCancel = vi.fn();
    render(<ConfirmDialog open title="제목" confirmLabel="확인함" busy onConfirm={() => {}} onCancel={onCancel} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("busy이면 두 버튼을 막고, danger이면 위험 버튼이다", () => {
    render(<ConfirmDialog open title="제목" confirmLabel="신고" tone="danger" busy onConfirm={() => {}} onCancel={() => {}} />);
    expect((screen.getByRole("button", { name: "취소" }) as HTMLButtonElement).disabled).toBe(true);
    const confirm = screen.getByRole("button", { name: "신고" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.className).toContain("cn-danger");
  });
});

describe("StatusBadge: 상태 색과 글자", () => {
  it.each([
    ["NORMAL", "정상", "bg-light-information"],
    ["CAUTION", "주의", "bg-light-warning"],
    ["DANGER", "위험", "bg-light-danger"],
  ] as const)("%s는 %s 글자와 %s 색", (level, label, cls) => {
    render(<StatusBadge level={level} />);
    expect(screen.getByText(label).className).toContain(cls);
  });
});

describe("formatKst*: 한국 시간 표시", () => {
  it("UTC 값도 KST로 바꿔 보인다", () => {
    expect(formatKstDateTime("2026-12-08T05:32:00Z")).toBe("2026년 12월 8일 14:32");
    expect(formatKstTime("2026-12-08T05:32:00Z")).toBe("14:32");
    expect(formatKstDate("2026-12-08T05:32:00Z")).toBe("2026년 12월 8일");
  });
  it("날짜가 넘어가는 UTC 시각은 KST 날짜로 센다", () => {
    expect(formatKstDateTime("2026-12-07T16:05:00Z")).toBe("2026년 12월 8일 01:05");
  });
  it("오프셋이 붙은 값은 그대로 같은 시각이다", () => {
    expect(formatKstDateTime("2026-12-08T14:32:00+09:00")).toBe("2026년 12월 8일 14:32");
  });
  it("자정은 24시가 아니라 00시다", () => {
    expect(formatKstTime("2026-12-07T15:00:00Z")).toBe("00:00");
  });
  it("잘못된 값은 -", () => {
    expect(formatKstDateTime("아님")).toBe("-");
  });
});

describe("PasswordInput", () => {
  it("보기 전환으로 입력란 종류가 바뀐다", () => {
    render(<PasswordInput label="비밀번호" />);
    const input = screen.getByLabelText("비밀번호") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "비밀번호 보기" }));
    expect(input.type).toBe("text");
    expect(screen.getByRole("button", { name: "비밀번호 숨기기" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("AppFrame", () => {
  it("제목 줄·본문·메뉴를 그리고 메뉴가 있으면 has-nav", () => {
    const { container } = render(
      <AppFrame
        title="홈"
        nav={<TabBar items={[{ key: "home", label: "홈", icon: "bread-home" }]} current="home" onSelect={() => {}} />}
      >
        본문
      </AppFrame>,
    );
    expect(screen.getByRole("heading", { name: "홈" })).toBeTruthy();
    expect(screen.getByRole("main").textContent).toBe("본문");
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeTruthy();
    expect(container.firstElementChild?.classList.contains("has-nav")).toBe(true);
  });

  it("제목이 없으면 제목 줄을 그리지 않는다", () => {
    render(<AppFrame centered>로그인</AppFrame>);
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.getByRole("main").classList.contains("centered")).toBe(true);
  });
});
