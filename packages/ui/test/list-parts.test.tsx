// #654 사건 목록에 쓰는 부품: 필터 줄, 목록 줄, 특징별 측정값 칸.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilterBar, ListCard, ListGroup, ListRow, MoreButton, RingTimer, StatGrid } from "../src/index.js";

afterEach(cleanup);

const STATUS = [
  { value: "ACTIVE", label: "진행 중" },
  { value: "CLOSED", label: "끝남" },
];
const NAMES = Array.from({ length: 8 }, (_, i) => ({ value: `r${i}`, label: `이름${i}` }));

describe("FilterBar: 필터 고르기 줄", () => {
  it("칩을 누르면 그 아래에 값 목록이 뜨고, 값을 고르면 알리고 닫는다", () => {
    const onChange = vi.fn();
    render(<FilterBar filters={[{ name: "상태", options: STATUS, value: null }]} onChange={onChange} />);
    const chip = screen.getByRole("button", { name: "상태" });
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chip);
    const menu = screen.getByRole("menu", { name: "상태" });
    expect(within(menu).getAllByRole("menuitemradio").map((b) => b.textContent)).toEqual(["전체", "진행 중", "끝남"]);
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "끝남" }));
    expect(onChange).toHaveBeenCalledWith("상태", "CLOSED");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("고른 값은 칩에 글자로 보이고, '전체'를 고르면 null로 알린다", () => {
    const onChange = vi.fn();
    render(<FilterBar filters={[{ name: "상태", options: STATUS, value: "ACTIVE" }]} onChange={onChange} />);
    const chip = screen.getByRole("button", { name: "진행 중" });
    expect(chip.className).toBe("on");
    fireEvent.click(chip);
    expect(screen.getByRole("menuitemradio", { name: "진행 중" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "전체" }));
    expect(onChange).toHaveBeenCalledWith("상태", null);
  });

  it("값이 7개를 넘으면 이름 검색 칸이 생기고, 검색하면 거른다", () => {
    render(<FilterBar filters={[{ name: "대상자", options: NAMES, value: null }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "대상자" }));
    const search = screen.getByRole("searchbox", { name: "대상자 검색" });
    fireEvent.change(search, { target: { value: "이름3" } });
    expect(screen.getAllByRole("menuitemradio").map((b) => b.textContent)).toEqual(["이름3"]);
    fireEvent.change(search, { target: { value: "없는이름" } });
    expect(screen.getByText("찾는 이름이 없습니다")).toBeTruthy();
  });

  it("값이 7개 이하이면 검색 칸이 없고, Esc나 밖을 누르면 닫는다", () => {
    render(<FilterBar filters={[{ name: "상태", options: STATUS, value: null }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "상태" }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "상태" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("목록은 칩 아래에 겹쳐 뜨고(본문을 밀지 않는 absolute) 왼쪽 위치를 직접 정한다", () => {
    render(<FilterBar filters={[{ name: "상태", options: STATUS, value: null }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "상태" }));
    const menu = screen.getByRole("menu") as HTMLElement;
    expect(menu.className).toBe("cn-menu");
    expect(menu.style.left).toMatch(/px$/);
  });
});

describe("ListRow: 목록 줄", () => {
  it("이름, 배지, 상태, 보조 줄, 결과를 보이고 줄 전체가 링크다", () => {
    render(
      <ListCard label="12월 14일">
        <li>
          <ListRow href="/incidents/1" name="홍○○" chips={<span>낙상 의심</span>} state="조치 완료" meta="14:32 · 거실" result="오탐" />
        </li>
        <li>
          <ListRow href="/incidents/2" name="김○○" meta="14:40" result="결과 입력 전" resultTodo />
        </li>
      </ListCard>,
    );
    const link = screen.getByRole("link", { name: /홍○○/ });
    expect(link.getAttribute("href")).toBe("/incidents/1");
    expect(within(link).getByText("조치 완료")).toBeTruthy();
    expect(within(link).getByText("14:32 · 거실")).toBeTruthy();
    expect(within(link).getByText("오탐").className).toBe("cn-listrow-result");
    expect(screen.getByText("결과 입력 전").className).toContain("todo");
    expect(screen.getByRole("list", { name: "12월 14일" })).toBeTruthy();
  });

  it("now 줄은 왼쪽 표시를 두고, as로 링크 부품을 바꿀 수 있다", () => {
    render(
      <ListGroup title="진행 중" count={1}>
        <ListRow as="button" type="button" variant="now" tone="danger" leading={<span data-testid="ring" />} name="박○○" state="1차 알림 중" />
      </ListGroup>,
    );
    const row = screen.getByRole("button", { name: /박○○/ });
    expect(row.className).toContain("cn-listrow now cn-tone-danger");
    expect(within(row).getByTestId("ring")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /진행 중/ }).textContent).toBe("진행 중 1건");
  });

  it("MoreButton을 누르면 알린다", () => {
    const onClick = vi.fn();
    render(<MoreButton onClick={onClick}>20건 더 보기</MoreButton>);
    fireEvent.click(screen.getByRole("button", { name: "20건 더 보기" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("StatGrid·RingTimer", () => {
  it("측정값을 이름과 값 칸으로 보인다", () => {
    render(<StatGrid label="특징별 측정값" items={[{ label: "내려간 속도", value: "1.8 m/s" }, { label: "누운 각도", value: "82°" }]} />);
    const grid = screen.getByLabelText("특징별 측정값");
    expect(within(grid).getByText("내려간 속도").tagName).toBe("DT");
    expect(within(grid).getByText("82°").tagName).toBe("DD");
  });

  it("남은 시간 줄: 글자 앞부분·시간·한 줄 안내를 보이고 timer 역할이다", () => {
    render(<RingTimer tone="danger" ratio={0.7} seconds={42} label="조치까지" time="0:42" sub="지나면 2차 담당자에게 알립니다" ariaLabel="조치까지 0:42" />);
    const timer = screen.getByRole("timer", { name: "조치까지 0:42" });
    expect(within(timer).getByText("0:42")).toBeTruthy();
    expect(within(timer).getByText("지나면 2차 담당자에게 알립니다")).toBeTruthy();
  });
});
