import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkbox, Switch, Tabs } from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("Checkbox (KRDS 체크 상자)", () => {
  it("글을 누르면 체크가 바뀌고, 설명·오류가 체크 상자에 연결된다", () => {
    const onChange = vi.fn();
    render(<Checkbox label="약관에 동의합니다" description="필수" error="동의해 주세요" checked={false} onChange={(e) => onChange(e.target.checked)} />);
    const box = screen.getByRole("checkbox", { name: "약관에 동의합니다" });
    expect(box.closest(".krds-form-check")).not.toBeNull();
    expect(box.getAttribute("aria-invalid")).toBe("true");
    const describedBy = box.getAttribute("aria-describedby")!.split(" ");
    expect(describedBy.map((id) => document.getElementById(id)?.textContent)).toEqual(["동의해 주세요", "필수"]);
    fireEvent.click(screen.getByText("약관에 동의합니다"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("오류가 없으면 aria-invalid를 두지 않는다", () => {
    render(<Checkbox label="동의" defaultChecked />);
    const box = screen.getByRole("checkbox", { name: "동의" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.hasAttribute("aria-invalid")).toBe(false);
    expect(box.hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("Switch (KRDS 토글)", () => {
  it("이름과 켜짐·꺼짐이 읽히고, 누르면 바꿀 값을 알린다. 값은 부른 쪽이 정한다", () => {
    const onChange = vi.fn();
    render(<Switch label="안방 데모 모드" checked={false} onChange={(e) => onChange(e.target.checked)} />);
    const toggle = screen.getByRole("switch", { name: "안방 데모 모드" }) as HTMLInputElement;
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(true);
    expect(toggle.checked).toBe(false);
  });
});

describe("Tabs (내용 탭)", () => {
  function Harness() {
    const [current, setCurrent] = useState<"a" | "b">("a");
    return (
      <Tabs
        label="문서"
        current={current}
        onSelect={setCurrent}
        items={[
          { key: "a", label: "가 문서", content: <p>가 내용</p> },
          { key: "b", label: "나 문서", content: <p>나 내용</p> },
        ]}
      />
    );
  }

  it("고른 탭의 내용만 보이고, 누르거나 화살표로 옮긴다", () => {
    render(<Harness />);
    const list = screen.getByRole("tablist", { name: "문서" });
    expect(list.closest(".krds-tab-area")).not.toBeNull();
    const a = screen.getByRole("tab", { name: "가 문서" });
    const b = screen.getByRole("tab", { name: "나 문서" });
    expect(a.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "가 문서" }).textContent).toBe("가 내용");
    expect(screen.queryByText("나 내용")).toBeNull();

    fireEvent.click(b);
    expect(b.getAttribute("aria-selected")).toBe("true");
    expect(b.closest("li")?.classList.contains("active")).toBe(true);
    expect(screen.getByRole("tabpanel", { name: "나 문서" }).textContent).toBe("나 내용");

    fireEvent.keyDown(b, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "가 문서" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "가 문서" }));
    fireEvent.keyDown(screen.getByRole("tab", { name: "가 문서" }), { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "나 문서" }).getAttribute("aria-selected")).toBe("true");
  });

  it("aria-controls는 그려진 패널만 가리킨다(고르지 않은 탭에는 없음)", () => {
    render(<Harness />);
    const a = screen.getByRole("tab", { name: "가 문서" });
    const b = screen.getByRole("tab", { name: "나 문서" });
    expect(document.getElementById(a.getAttribute("aria-controls")!)?.getAttribute("role")).toBe("tabpanel");
    expect(b.hasAttribute("aria-controls")).toBe(false);
    fireEvent.click(b);
    expect(a.hasAttribute("aria-controls")).toBe(false);
    expect(document.getElementById(b.getAttribute("aria-controls")!)?.textContent).toBe("나 내용");
  });
});
