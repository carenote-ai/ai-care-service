import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Select } from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("Select (KRDS 선택 상자)", () => {
  const options = [
    { value: "A", label: "가" },
    { value: "B", label: "나" },
  ];

  it("레이블과 도움말·오류가 선택 상자에 연결되고 KRDS 클래스를 쓴다", () => {
    render(<Select label="동작" options={options} hint="하나를 고릅니다" error="동작을 골라 주세요" />);
    const select = screen.getByLabelText("동작");
    expect(select.tagName).toBe("SELECT");
    expect(select.className).toBe("krds-form-select");
    expect(select.getAttribute("aria-invalid")).toBe("true");
    const describedBy = select.getAttribute("aria-describedby")!.split(" ");
    expect(describedBy.map((id) => document.getElementById(id)?.textContent)).toEqual(["동작을 골라 주세요", "하나를 고릅니다"]);
    expect(select.closest(".form-conts")?.classList.contains("is-error")).toBe(true);
  });

  it("`placeholder`가 있으면 빈 값 선택지가 맨 위에 생기고, 고르면 onChange가 값을 준다", () => {
    const onChange = vi.fn();
    render(<Select label="동작" options={options} placeholder="전체" value="" onChange={(e) => onChange(e.target.value)} size="medium" />);
    const select = screen.getByLabelText("동작") as HTMLSelectElement;
    expect(select.className).toBe("krds-form-select medium");
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ["", "전체"],
      ["A", "가"],
      ["B", "나"],
    ]);
    fireEvent.change(select, { target: { value: "B" } });
    expect(onChange).toHaveBeenCalledWith("B");
  });
});
