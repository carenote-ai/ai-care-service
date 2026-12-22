import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionBar, Alert, Badge, Button, Card, EmergencyBand, Modal, TabBar, TextInput, TimerBar } from "../src/index.js";

afterEach(() => {
  cleanup();
  document.documentElement.className = "";
});

describe("KRDS를 감싼 부품", () => {
  it("Button: KRDS 클래스는 부품 안에만 있고, 위험 버튼은 cn-danger를 더한다", () => {
    render(
      <>
        <Button>확인</Button>
        <Button variant="secondary" size="medium">
          취소
        </Button>
        <Button variant="danger">119 신고</Button>
      </>,
    );
    expect(screen.getByRole("button", { name: "확인" }).className).toBe("krds-btn primary large");
    expect(screen.getByRole("button", { name: "취소" }).className).toBe("krds-btn secondary medium");
    expect(screen.getByRole("button", { name: "119 신고" }).className).toBe("krds-btn primary cn-danger large");
    expect(screen.getByRole("button", { name: "확인" }).getAttribute("type")).toBe("button");
  });

  it("Badge: 상태 색과 글자를 함께 보인다", () => {
    render(
      <>
        <Badge tone="information">정상</Badge>
        <Badge tone="warning" appearance="outline">
          주의
        </Badge>
        <Badge tone="danger" appearance="solid" size="large">
          위험
        </Badge>
      </>,
    );
    expect(screen.getByText("정상").className).toBe("krds-badge bg-light-information");
    expect(screen.getByText("주의").className).toBe("krds-badge outline-warning");
    expect(screen.getByText("위험").className).toBe("krds-badge bg-danger large");
  });

  it("TextInput: 레이블과 도움말·오류가 입력란에 연결된다", () => {
    render(<TextInput label="이름" hint="실명을 적습니다" error="이름을 적어 주세요" />);
    const input = screen.getByLabelText("이름");
    expect(input.className).toBe("krds-input");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby")!.split(" ");
    expect(describedBy.map((id) => document.getElementById(id)?.textContent)).toEqual([
      "이름을 적어 주세요",
      "실명을 적습니다",
    ]);
    expect(input.closest(".form-conts")?.classList.contains("is-error")).toBe(true);
  });
});

function ModalHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        열기
      </button>
      <Modal
        open={open}
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
        title="조치 확인"
        actions={
          <>
            <Button variant="tertiary" size="medium">
              취소
            </Button>
            <Button size="medium">확인</Button>
          </>
        }
      >
        <p>내용</p>
      </Modal>
    </>
  );
}

describe("Modal", () => {
  it("열면 첫 버튼에 초점, 배경 스크롤 잠금, Esc로 닫고 연 버튼에 초점을 돌려준다", () => {
    const onClose = vi.fn();
    render(<ModalHarness onClose={onClose} />);
    const opener = screen.getByRole("button", { name: "열기" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "조치 확인" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.className).toBe("krds-modal shown in");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "취소" }));
    expect(document.documentElement.classList.contains("cn-scroll-lock")).toBe(true);

    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.documentElement.classList.contains("cn-scroll-lock")).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("Tab은 창 안에서만 돈다", () => {
    render(<ModalHarness />);
    fireEvent.click(screen.getByRole("button", { name: "열기" }));
    const first = screen.getByRole("button", { name: "취소" });
    const last = screen.getByRole("button", { name: "닫기" });

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});

describe("직접 만든 부품", () => {
  it("Alert: 위험은 alert, 나머지는 status", () => {
    render(
      <>
        <Alert tone="danger" title="연결 끊김">
          감지 폰을 확인하세요
        </Alert>
        <Alert tone="info" title="안내" />
      </>,
    );
    expect(screen.getByRole("alert").className).toBe("cn-alert danger");
    expect(screen.getByRole("status").className).toBe("cn-alert info");
  });

  it("TabBar: 고른 탭에 aria-current, 누르면 onSelect", () => {
    const onSelect = vi.fn();
    render(
      <TabBar
        items={[
          { key: "home", label: "홈", icon: "bread-home" },
          { key: "me", label: "내 정보", icon: "my" },
        ]}
        current="home"
        onSelect={onSelect}
      />,
    );
    expect(screen.getByRole("button", { name: "홈" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "내 정보" }).getAttribute("aria-current")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "내 정보" }));
    expect(onSelect).toHaveBeenCalledWith("me");
  });

  it("TabBar: 건수가 있으면 아이콘 오른쪽 위에 건수를 붙이고 읽기 이름에 설명을 더한다, 0이면 붙이지 않는다", () => {
    const items = (count: number) => [
      { key: "home", label: "홈", icon: "bread-home" as const },
      { key: "noti", label: "알림", icon: "tooltip" as const, badge: { count, label: `읽지 않은 알림 ${count}건` } },
    ];
    const { rerender } = render(<TabBar items={items(3)} current="home" onSelect={() => {}} />);
    expect(screen.getByRole("button", { name: "알림, 읽지 않은 알림 3건" }).textContent).toBe("3알림");
    rerender(<TabBar items={items(120)} current="home" onSelect={() => {}} />);
    expect(screen.getByRole("button", { name: "알림, 읽지 않은 알림 120건" }).textContent).toBe("99+알림");
    rerender(<TabBar items={items(0)} current="home" onSelect={() => {}} />);
    expect(screen.getByRole("button", { name: "알림" }).textContent).toBe("알림");
  });

  it("TimerBar: 비율을 0~1로 자르고 남은 시간은 글자로 보인다", () => {
    const { container } = render(<TimerBar ratio={1.4} label="1분 20초 남음" hint="지나면 보호자에게 알림" />);
    expect(screen.getByText("1분 20초 남음")).toBeTruthy();
    expect((container.querySelector(".cn-timer-fill") as HTMLElement).style.width).toBe("100%");
  });

  it("Card, EmergencyBand, ActionBar", () => {
    const onClick = vi.fn();
    render(
      <>
        <Card title="홍○○ 님">본문</Card>
        <EmergencyBand onClick={onClick}>다른 사건 2건</EmergencyBand>
        <ActionBar>
          <Button size="medium">직접 대응</Button>
        </ActionBar>
      </>,
    );
    expect(screen.getByRole("heading", { name: "홍○○ 님" }).className).toBe("cn-card-title");
    fireEvent.click(screen.getByRole("button", { name: "다른 사건 2건" }));
    expect(onClick).toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "조치" }).className).toBe("cn-actions");
  });

  it("Card: aside는 제목 줄 오른쪽에 붙고, 없으면 제목 줄을 감싸지 않는다", () => {
    render(
      <>
        <Card title="오늘의 한 줄 요약" titleAs="h2" aside="2026. 12. 9.">
          본문
        </Card>
        <Card title="권고 사항">본문</Card>
      </>,
    );
    const heading = screen.getByRole("heading", { name: "오늘의 한 줄 요약" });
    expect(heading.parentElement?.className).toBe("cn-card-head");
    expect(screen.getByText("2026. 12. 9.").className).toBe("cn-card-aside");
    expect(screen.getByRole("heading", { name: "권고 사항" }).parentElement?.className).toBe("cn-card");
  });
});
