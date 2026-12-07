import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyTextScale,
  getDisplayMode,
  initTextScale,
  loadTextScale,
  setDisplayMode,
  setTextScale,
  TEXT_SCALE_STORAGE_KEY,
} from "../src/display.js";

const root = document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute("style");
  root.removeAttribute("data-krds-mode");
  root.removeAttribute("data-cn-text");
});
afterEach(() => localStorage.clear());

describe("화면 모드", () => {
  it("선명한 화면은 루트의 data-krds-mode로 켜고 끈다", () => {
    setDisplayMode("high-contrast");
    expect(root.getAttribute("data-krds-mode")).toBe("high-contrast");
    expect(getDisplayMode()).toBe("high-contrast");
    setDisplayMode("default");
    expect(root.hasAttribute("data-krds-mode")).toBe(false);
  });
});

describe("글자 크기", () => {
  it("배율을 루트 글자 크기(KRDS 62.5%)에 곱한다", () => {
    applyTextScale(1.5);
    expect(root.style.getPropertyValue("font-size")).toBe("calc(var(--krds-font-size-base) * 1.5)");
    applyTextScale(1);
    expect(root.style.getPropertyValue("font-size")).toBe("");
  });

  it("1.3배 이상이면 data-cn-text=large (조치 버튼 두 줄 배치)", () => {
    applyTextScale(1.1);
    expect(root.hasAttribute("data-cn-text")).toBe(false);
    applyTextScale(1.3);
    expect(root.getAttribute("data-cn-text")).toBe("large");
  });

  it("고른 값은 기기(localStorage)에만 저장하고 다음에 불러온다", () => {
    setTextScale(1.3);
    expect(localStorage.getItem(TEXT_SCALE_STORAGE_KEY)).toBe("1.3");
    expect(loadTextScale()).toBe(1.3);
    root.removeAttribute("style");
    expect(initTextScale(1.1)).toBe(1.3);
  });

  it("저장된 값이 없거나 5단계가 아니면 기본값", () => {
    expect(initTextScale(1.1)).toBe(1.1);
    localStorage.setItem(TEXT_SCALE_STORAGE_KEY, "2");
    expect(loadTextScale()).toBeNull();
    expect(initTextScale()).toBe(1);
  });
});
