// #655 안부확인 입력 화면의 부품: 값 하나 고르는 칸(PickField), 선택 버튼 묶음(ChoiceButtons), 더하기·빼기 칸(Stepper).
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChoiceButtons, PickField, Stepper } from "../src/index.js";

afterEach(cleanup);

const NAMES = Array.from({ length: 8 }, (_, i) => ({ value: `r${i}`, label: `이름${i} 님` }));
const DAYS = [
  { value: "2026-12-14", label: "12월 14일 (월) 오늘" },
  { value: "2026-12-13", label: "12월 13일 (일)" },
];

describe("PickField: 값 하나 고르는 칸", () => {
  it("값이 적힌 버튼을 누르면 아래에 목록이 뜨고, 고르면 알리고 닫는다", () => {
    const onChange = vi.fn();
    render(<PickField label="일자" value="2026-12-14" options={DAYS} onChange={onChange} />);
    const button = screen.getByRole("button", { name: "일자 12월 14일 (월) 오늘" });
    expect(button.textContent).toBe("12월 14일 (월) 오늘");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    const menu = screen.getByRole("menu", { name: "일자" });
    expect(within(menu).getByRole("menuitemradio", { name: "12월 14일 (월) 오늘" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "12월 13일 (일)" }));
    expect(onChange).toHaveBeenCalledWith("2026-12-13");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("목록 모양은 FilterBar와 같은 클래스(cn-menu)이고, '전체' 줄이 없다", () => {
    render(<PickField label="일자" value={null} options={DAYS} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "일자 고르세요" }));
    const menu = screen.getByRole("menu");
    expect(menu.className).toBe("cn-menu");
    expect(within(menu).getAllByRole("menuitemradio").map((b) => b.textContent)).toEqual(["12월 14일 (월) 오늘", "12월 13일 (일)"]);
  });

  it("이름 목록(search)만 7개를 넘으면 검색 칸이 생긴다", () => {
    const { rerender } = render(<PickField label="대상자" value="r0" options={NAMES} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "대상자 이름0 님" }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    rerender(<PickField label="대상자" value="r0" options={NAMES} onChange={() => {}} search />);
    fireEvent.click(screen.getByRole("button", { name: "대상자 이름0 님" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "대상자 검색" }), { target: { value: "이름5" } });
    expect(screen.getAllByRole("menuitemradio").map((b) => b.textContent)).toEqual(["이름5 님"]);
  });

  it("'찾는 이름이 없습니다'는 검색 칸이 있을 때만 보인다(빈 일자 목록에는 없음)", () => {
    const { rerender } = render(<PickField label="일자" value={null} options={[]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "일자 고르세요" }));
    expect(screen.queryByText("찾는 이름이 없습니다")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    rerender(<PickField label="대상자" value={null} options={NAMES} onChange={() => {}} search />);
    fireEvent.click(screen.getByRole("button", { name: "대상자 고르세요" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "대상자 검색" }), { target: { value: "없는 이름" } });
    expect(screen.getByText("찾는 이름이 없습니다")).toBeTruthy();
  });

  it("막혀 있으면 목록을 열지 않고, invalid면 표시 클래스가 붙는다", () => {
    render(<PickField label="대상자" value="r0" options={NAMES} onChange={() => {}} disabled invalid />);
    const button = screen.getByRole("button", { name: "대상자 이름0 님" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.closest(".cn-pickfield")!.className).toContain("invalid");
  });
});

describe("ChoiceButtons: 선택 버튼 묶음", () => {
  const OPTIONS = [
    { value: "GOOD", label: "양호" },
    { value: "CAUTION", label: "주의" },
    { value: "ABNORMAL", label: "이상" },
  ];

  it("radiogroup 안의 radio 버튼이고, 고른 것은 aria-checked로 알린다", () => {
    function Harness() {
      const [value, setValue] = useState<string | null>(null);
      return <ChoiceButtons label="건강 컨디션" options={OPTIONS} value={value} onChange={setValue} />;
    }
    render(<Harness />);
    const group = screen.getByRole("radiogroup", { name: "건강 컨디션" });
    expect(within(group).getAllByRole("radio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    fireEvent.click(within(group).getByRole("radio", { name: "주의" }));
    expect(within(group).getByRole("radio", { name: "주의" }).getAttribute("aria-checked")).toBe("true");
  });

  it("크기·칸 수·표시는 클래스와 --cols로만 정한다(제공 형태 44px = large)", () => {
    render(<ChoiceButtons label="제공 형태" options={OPTIONS.slice(0, 2)} value={null} onChange={() => {}} size="large" invalid="danger" />);
    const group = screen.getByRole("radiogroup", { name: "제공 형태" });
    expect(group.className).toBe("cn-choices large danger");
    expect(group.style.getPropertyValue("--cols")).toBe("2");
    expect(group.getAttribute("aria-invalid")).toBe("true");
  });

  it("선택지가 4개면 두 칸씩 놓는다", () => {
    const four = [...OPTIONS, { value: "X", label: "기타" }];
    render(<ChoiceButtons label="음성 이상" options={four} value={null} onChange={() => {}} />);
    expect(screen.getByRole("radiogroup").style.getPropertyValue("--cols")).toBe("2");
  });
});

describe("Stepper: 더하기·빼기 칸", () => {
  function Harness({ min = 0, max = 9, start = null }: { min?: number; max?: number; start?: number | null }) {
    const [value, setValue] = useState<number | null>(start);
    return <Stepper label="끼니 수" value={value} onChange={setValue} min={min} max={max} unit="끼" />;
  }

  it("비어 있으면 '–'이고, 늘리기·줄이기로 값을 바꾸며 범위를 넘지 않는다", () => {
    render(<Harness max={2} />);
    const group = screen.getByRole("group", { name: "끼니 수" });
    expect(within(group).getByRole("status").textContent).toBe("–");
    fireEvent.click(within(group).getByRole("button", { name: "끼니 수 늘리기" }));
    expect(within(group).getByRole("status").textContent).toBe("1끼");
    fireEvent.click(within(group).getByRole("button", { name: "끼니 수 늘리기" }));
    fireEvent.click(within(group).getByRole("button", { name: "끼니 수 늘리기" }));
    expect(within(group).getByRole("status").textContent).toBe("2끼");
    expect((within(group).getByRole("button", { name: "끼니 수 늘리기" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(group).getByRole("button", { name: "끼니 수 줄이기" }));
    fireEvent.click(within(group).getByRole("button", { name: "끼니 수 줄이기" }));
    expect(within(group).getByRole("status").textContent).toBe("0끼");
    expect((within(group).getByRole("button", { name: "끼니 수 줄이기" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("비어 있을 때 줄이기를 누르면 가장 작은 값이 된다", () => {
    render(<Harness min={1} />);
    fireEvent.click(screen.getByRole("button", { name: "끼니 수 줄이기" }));
    expect(screen.getByRole("status").textContent).toBe("1끼");
  });
});
