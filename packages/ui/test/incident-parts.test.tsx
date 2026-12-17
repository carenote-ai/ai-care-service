// #125 긴급 창에 쓰는 부품: 사건 카드, 전체 화면 창, 위쪽 알림 띠.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, ConfirmDialog, CountRing, EmergencyBand, IncidentCard, Modal, NoticeStrip, shortTime } from "../src/index.js";

afterEach(() => {
  cleanup();
  document.documentElement.className = "";
});

describe("IncidentCard: 사건 카드", () => {
  it("사건 종류, 성명, 카메라 위치, 감지 시각, 남은 시간, 확인하기 버튼을 보인다", () => {
    const onAction = vi.fn();
    render(
      <IncidentCard
        tone="danger"
        title="낙상 의심"
        name="홍○○"
        place="거실"
        detectedAt="14:32"
        remaining="0:42"
        actionLabel="확인하기"
        onAction={onAction}
      />,
    );
    const card = screen.getByRole("article", { name: /낙상 의심/ });
    const view = within(card);
    expect(view.getByText("홍○○")).toBeTruthy();
    expect(view.getByText("거실")).toBeTruthy();
    expect(view.getByText("14:32")).toBeTruthy();
    expect(view.getByText("0:42")).toBeTruthy();
    // 남은 시간은 읽는 도구가 매초 읽지 않도록 timer 역할입니다.
    expect(view.getByText("0:42").getAttribute("role")).toBe("timer");
    fireEvent.click(view.getByRole("button", { name: "확인하기" }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("대응 중 카드는 회색(info) 색 클래스를 쓴다", () => {
    render(<IncidentCard tone="info" size="compact" title="낙상 의심" badge="대응 중" name="김○○" detectedAt="09:10" actionLabel="확인하기" onAction={() => {}} />);
    expect(screen.getByRole("article").className).toBe("cn-alertcard compact cn-tone-info");
    expect(screen.getByText("대응 중")).toBeTruthy();
  });

  it("배지는 글자로 보이고, 색(tone)과 크기(size)는 클래스로만 정해진다", () => {
    render(<IncidentCard tone="success" size="compact" title="낙상 의심" badge="움직임 확인" name="김○○" detectedAt="09:10" actionLabel="확인하기" onAction={() => {}} />);
    expect(screen.getByText("움직임 확인")).toBeTruthy();
    const card = screen.getByRole("article");
    expect(card.className).toBe("cn-alertcard compact cn-tone-success");
  });

  it("카메라 위치와 남은 시간이 없으면 그 줄을 그리지 않는다", () => {
    render(<IncidentCard tone="danger" title="도움 요청" name="이○○" detectedAt="09:10" actionLabel="확인하기" onAction={() => {}} />);
    expect(screen.queryByText("카메라")).toBeNull();
    expect(screen.queryByText("남은 시간")).toBeNull();
  });
});

describe("Modal 전체 화면", () => {
  it("fullScreen이면 KRDS full 형태로 그리고, alertdialog 역할과 Esc·초점 가두기는 그대로 동작한다", () => {
    const onClose = vi.fn();
    render(
      <>
        <button type="button">뒤 화면</button>
        <Modal
          open
          fullScreen
          role="alertdialog"
          title="긴급 알림"
          showClose={false}
          onClose={onClose}
          actions={<Button size="medium">나중에</Button>}
        >
          <Button size="medium">확인하기</Button>
        </Modal>
      </>,
    );
    const dialog = screen.getByRole("alertdialog", { name: "긴급 알림" });
    expect(dialog.getAttribute("data-type")).toBe("full");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "확인하기" }));
    // 마지막 버튼에서 Tab → 첫 버튼
    screen.getByRole("button", { name: "나중에" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "확인하기" }));
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("창 위에 창이 겹치면(로그아웃 확인 위의 긴급 창) Esc는 맨 위 창만 닫고, 아래 창이 남는 동안 배경 스크롤 잠금을 풀지 않는다", () => {
    const onCloseBelow = vi.fn();
    const onCloseTop = vi.fn();
    const view = (topOpen: boolean) => (
      <>
        <Modal open title="로그아웃" onClose={onCloseBelow}>
          <Button size="medium">로그아웃</Button>
        </Modal>
        <Modal open={topOpen} fullScreen role="alertdialog" title="긴급 알림" showClose={false} onClose={onCloseTop}>
          <Button size="medium">확인하기</Button>
        </Modal>
      </>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onCloseTop).toHaveBeenCalledTimes(1);
    expect(onCloseBelow).not.toHaveBeenCalled();
    rerender(view(false));
    expect(document.documentElement.classList.contains("cn-scroll-lock")).toBe(true);
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onCloseBelow).toHaveBeenCalledTimes(1);
  });

  it("초점이 있던 버튼이 사라져도(카드가 빠짐) Tab은 창 밖으로 나가지 않는다", () => {
    const view = (withCard: boolean) => (
      <>
        <button type="button">뒤 화면</button>
        <Modal open title="긴급 알림" showClose={false} onClose={() => {}} actions={<Button size="medium">나중에</Button>}>
          {withCard ? <Button size="medium">확인하기</Button> : null}
        </Modal>
      </>
    );
    const { rerender } = render(view(true));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "확인하기" }));
    rerender(view(false));
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "나중에" }));
  });

  it("fullScreen이 아니면 data-type이 없고 기본 역할은 dialog", () => {
    render(
      <Modal open title="제목" onClose={() => {}}>
        본문
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "제목" });
    expect(dialog.getAttribute("data-type")).toBeNull();
  });
});

describe("EmergencyBand sticky, NoticeStrip", () => {
  it("sticky 띠는 위에 붙는 클래스를 더한다", () => {
    render(
      <EmergencyBand sticky onClick={() => {}}>
        진행 중 사건 2건
      </EmergencyBand>,
    );
    expect(screen.getByRole("button", { name: "진행 중 사건 2건" }).className).toBe("cn-band sticky");
  });

  it("NoticeStrip: 일반 알림 문구를 status로 읽히고, 닫기 버튼으로 닫는다", () => {
    const onClose = vi.fn();
    render(<NoticeStrip onClose={onClose}>새 알림이 있습니다</NoticeStrip>);
    expect(screen.getByRole("status").textContent).toContain("새 알림이 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("IncidentCard: 한 건·여러 건 모양", () => {
  it("한 건이면 남은 시간 아래에 시간이 지나면 일어날 일 한 줄을 보인다", () => {
    render(
      <IncidentCard
        tone="danger"
        title="낙상 의심"
        name="홍○○"
        place="거실"
        detectedAt="14:32"
        remaining="0:42"
        remainingLabel="조치까지"
        after="지나면 2차 담당자에게 알립니다"
        ratio={0.7}
        pill="즉시 확인이 필요합니다"
        actionLabel="확인하기"
        onAction={() => {}}
      />,
    );
    expect(screen.getByText("조치까지")).toBeTruthy();
    expect(screen.getByText("지나면 2차 담당자에게 알립니다")).toBeTruthy();
    expect(screen.getByText("즉시 확인이 필요합니다")).toBeTruthy();
    expect(screen.getByRole("timer").textContent).toBe("0:42");
  });

  it("남은 시간이 없으면 시간 줄 대신 안내를 보이고 고리는 옅은 선만 그린다", () => {
    const { container } = render(
      <IncidentCard tone="success" title="낙상 의심" name="최○○" note="움직임이 다시 확인되었습니다(14:31)." noteHint="상태를 확인한 뒤 사건을 끝내 주세요." actionLabel="확인하기" onAction={() => {}} />,
    );
    expect(screen.getByText(/움직임이 다시 확인되었습니다/)).toBeTruthy();
    expect(screen.queryByRole("timer")).toBeNull();
    expect(container.querySelector(".cn-cring .fill")).toBeNull();
  });

  it("여러 건이면 작은 카드: 고리 안에 짧은 남은 시간이 있고, 읽는 도구에는 뜻을 붙여 읽어 준다", () => {
    const { container } = render(
      <IncidentCard
        tone="danger"
        size="compact"
        title="낙상 의심"
        badge="상태를 볼 수 없음"
        name="박○○"
        place="욕실 앞"
        detectedAt="14:31"
        remaining="0:35"
        remainingLabel="119까지"
        remainingSeconds={35}
        ratio={0.5}
        actionLabel="확인하기"
        onAction={() => {}}
      />,
    );
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("119까지 0:35");
    expect(container.querySelector(".cn-cring-text")?.textContent).toBe("35초");
    expect(screen.getByText("상태를 볼 수 없음")).toBeTruthy();
  });
});

describe("CountRing: 남은 시간 고리", () => {
  it("shortTime: 1분 미만은 초, 그 이상은 분:초", () => {
    expect(shortTime(16)).toBe("16초");
    expect(shortTime(59.2)).toBe("1:00");
    expect(shortTime(108)).toBe("1:48");
    expect(shortTime(-3)).toBe("0초");
  });

  it("남은 비율만큼 고리가 줄고, 범위를 벗어나는 값은 0~1로 자른다", () => {
    const { container, rerender } = render(<CountRing tone="danger" size={48} ratio={0.25} text="15초" />);
    const fill = () => container.querySelector(".cn-cring .fill") as SVGCircleElement;
    const c = Number(fill().getAttribute("stroke-dasharray"));
    expect(Number(fill().getAttribute("stroke-dashoffset"))).toBeCloseTo(c * 0.75, 3);
    rerender(<CountRing tone="danger" size={48} ratio={3} text="15초" />);
    expect(Number(fill().getAttribute("stroke-dashoffset"))).toBeCloseTo(0, 3);
  });

  it("고리 두께는 96px 이상이 8, 그보다 작으면 4이고 읽는 도구에는 숨긴다", () => {
    const { container, rerender } = render(<CountRing size={128} ratio={1} filled icon="alert" />);
    expect(container.querySelector(".track")?.getAttribute("stroke-width")).toBe("8");
    expect(container.querySelector(".cn-cring")?.getAttribute("aria-hidden")).toBe("true");
    rerender(<CountRing size={48} ratio={1} />);
    expect(container.querySelector(".track")?.getAttribute("stroke-width")).toBe("4");
  });
});

describe("아래에서 올라오는 창", () => {
  it("ConfirmDialog sheet이면 cn-sheet 클래스로 그린다", () => {
    render(
      <ConfirmDialog open sheet title="조치 확인" confirmLabel="확인" onConfirm={() => {}} onCancel={() => {}}>
        내용
      </ConfirmDialog>,
    );
    expect(screen.getByRole("dialog", { name: "조치 확인" }).className).toContain("cn-sheet");
  });
});
