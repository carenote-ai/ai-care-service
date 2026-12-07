// #132: 조치 확인 창(`ST-021`)에 쓰는 부품: 선택 칩(종료 수단), 여러 줄 입력(메모), 확인 버튼만 막는 확인 창.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChoiceChips, ConfirmDialog, TextArea } from "../src/index.js";

afterEach(() => {
  cleanup();
  document.documentElement.className = "";
});

const METHODS = [
  { value: "SCREEN_ONLY", label: "화면만 보고" },
  { value: "PHONE", label: "전화" },
  { value: "VISIT", label: "방문" },
] as const;

describe("ChoiceChips: 하나만 고르는 알약 선택", () => {
  it("묶음 이름과 선택지가 보이고, 고르기 전에는 아무것도 선택되어 있지 않다", () => {
    render(<ChoiceChips label="종료 수단" options={METHODS} value={null} onChange={() => {}} />);
    const group = screen.getByRole("radiogroup", { name: "종료 수단" });
    expect(group).toBeTruthy();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.labels?.[0]?.textContent)).toEqual(["화면만 보고", "전화", "방문"]);
    expect(radios.some((r) => r.checked)).toBe(false);
  });

  it("누르면 그 값으로 onChange가 불리고, 고른 값만 선택 표시가 된다", () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<(typeof METHODS)[number]["value"] | null>(null);
      return (
        <ChoiceChips
          label="종료 수단"
          options={METHODS}
          value={value}
          onChange={(v) => {
            onChange(v);
            setValue(v);
          }}
        />
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("radio", { name: "전화" }));
    expect(onChange).toHaveBeenCalledWith("PHONE");
    expect((screen.getByRole("radio", { name: "전화" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: "방문" }) as HTMLInputElement).checked).toBe(false);
  });

  it("disabled이면 고를 수 없다", () => {
    render(<ChoiceChips label="종료 수단" options={METHODS} value={null} onChange={() => {}} disabled />);
    expect((screen.getByRole("radio", { name: "방문" }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe("TextArea: 여러 줄 입력", () => {
  it("레이블로 찾을 수 있고, 입력하면 onChange에 글자가 온다", () => {
    const onChange = vi.fn();
    render(<TextArea label="메모(선택)" value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("메모(선택)"), { target: { value: "현관 앞에 있음" } });
    expect(onChange).toHaveBeenCalledWith("현관 앞에 있음");
  });

  it("글자 수 제한이 있으면 '12/200'처럼 세고, maxLength가 입력란에 걸린다", () => {
    render(<TextArea label="메모(선택)" value="가나다" maxLength={200} onChange={() => {}} />);
    const area = screen.getByLabelText("메모(선택)") as HTMLTextAreaElement;
    expect(area.maxLength).toBe(200);
    expect(document.querySelector(".textarea-count")?.textContent).toBe("3/200");
  });
});

describe("ConfirmDialog: 확인 버튼만 막기", () => {
  it("confirmDisabled이면 확인은 눌리지 않고 취소는 눌린다", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog open title="조치 확인" confirmLabel="확인" confirmDisabled onConfirm={onConfirm} onCancel={onCancel}>
        내용
      </ConfirmDialog>,
    );
    const confirm = screen.getByRole("button", { name: "확인" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(onCancel).toHaveBeenCalled();
  });
});
