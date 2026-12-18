// #212 할 일 4: 기본 색을 바꾼 뒤의 대비 검사. 버튼 글자와 채움, 본문 글자와 배경의 대비가
// 기본 화면과 선명한 화면에서 4.5:1 이상인지 토큰 원본(theme.json)으로 계산합니다(문서 4-3).
// 계산은 토큰 원본 → KRDS 변수 → 부품 규칙을 끝까지 따라가 최종 색을 읽습니다(css-cascade.ts).
import { describe, expect, it } from "vitest";
import { Cascade, compileWithTheme, readTheme, type Theme } from "./css-cascade.js";

const MIN_RATIO = 4.5;

type Pair = { name: string; mode: "default" | "high-contrast"; fg: string; bg: string; ratio: number };

/** WCAG 대비 비율. `#rrggbb` 두 색을 받습니다. */
export function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const hex6 = (value: string): string => {
  const m = /#[0-9a-f]{6}/i.exec(value);
  if (!m) throw new Error(`색 값을 읽지 못했습니다: ${value}`);
  return m[0].toLowerCase();
};

/**
 * 알고 정해 둔 예외. 12/11 사용자 결정으로 주 색을 밝은 초록(primary 50단계 `#47c98d`)으로 바꿨고,
 * 그 위 흰 글자는 2.1:1로 4.5:1에 못 미칩니다(문서 4-3, 11-13, theme.json primary의 $comment).
 * 예외는 이 값 그대로일 때만 통합니다. primary 50단계를 다른 낮은 대비 색으로 바꾸면 이 예외에 걸리지 않아 실패합니다.
 */
const KNOWN_EXCEPTIONS: ReadonlyArray<{ name: string; mode: Pair["mode"]; bg: string; reason: string }> = [
  { name: "기본 버튼 글자 / 채움", mode: "default", bg: "#47c98d", reason: "12/11 사용자 결정: 밝은 초록 주 색(문서 11-13). 선명한 화면은 이 값을 쓰지 않음" },
];

/** theme로 계산한 모든 대비 쌍 */
export async function contrastPairs(theme: Theme): Promise<Pair[]> {
  const css = new Cascade(await compileWithTheme(theme, ["bg-primary"]));
  const pairs: Pair[] = [];
  for (const mode of ["default", "high-contrast"] as const) {
    const hc = mode === "high-contrast";
    const read = (prop: string, selectors: string[]) => hex6(css.resolve(prop, selectors, hc));
    const page = hex6(css.resolve("--cn-page", [], hc));
    const gray = hex6(css.resolve("--cn-page-gray", [], hc));
    const surface = hex6(css.resolve("--cn-surface", [], hc));
    const fg = hex6(css.resolve("--cn-fg", [], hc));
    const subtle = hex6(css.resolve("--cn-fg-subtle", [], hc));
    const link = hex6(css.resolve("--cn-fg-primary", [], hc));
    const add = (name: string, a: string, b: string) => pairs.push({ name, mode, fg: a, bg: b, ratio: contrast(a, b) });

    // 버튼 글자와 채움
    const primary = [".krds-btn", ".krds-btn.primary"];
    const danger = [".krds-btn", ".krds-btn.primary", ".krds-btn.cn-danger"];
    const secondary = [".krds-btn", ".krds-btn.secondary"];
    add("기본 버튼 글자 / 채움", read("color", primary), read("background-color", primary));
    add("위험 버튼 글자 / 채움", read("color", danger), read("background-color", danger));
    add("보조 버튼 글자 / 채움", read("color", secondary), read("background-color", secondary));
    add("투명 버튼 글자 / 화면 바탕", read("color", [".krds-btn", ".krds-btn.tertiary"]), page);
    // 본문 글자와 배경
    for (const [label, bg] of [["흰 바탕", page], ["회색 바탕", gray], ["카드 바탕", surface]] as const) {
      add(`본문 글자 / ${label}`, fg, bg);
      add(`보조 글자 / ${label}`, subtle, bg);
      add(`주 색 글자(링크·고른 탭) / ${label}`, link, bg);
    }
  }
  return pairs;
}

/** 4.5:1에 못 미치는 쌍(알고 정한 예외 제외) */
export function contrastFailures(pairs: Pair[]): Pair[] {
  return pairs.filter((p) => p.ratio < MIN_RATIO && !KNOWN_EXCEPTIONS.some((e) => e.name === p.name && e.mode === p.mode && e.bg === p.bg));
}

const show = (p: Pair) => `${p.mode} ${p.name}: ${p.fg} / ${p.bg} = ${p.ratio.toFixed(2)}:1`;

describe("대비 검사(4.5:1)", () => {
  it("지금 색은 기본 화면과 선명한 화면 모두 버튼·본문 대비가 4.5:1 이상이다(알고 정한 예외 하나 제외)", async () => {
    const pairs = await contrastPairs(readTheme());
    expect(pairs.length).toBeGreaterThan(20);
    const failures = contrastFailures(pairs);
    expect(failures.map(show)).toEqual([]);
    // 예외는 실제로 4.5:1에 못 미칠 때만 필요합니다. 색을 고쳐 대비가 충분해지면 이 예외를 지우세요.
    for (const e of KNOWN_EXCEPTIONS) {
      const hit = pairs.find((p) => p.name === e.name && p.mode === e.mode);
      expect(hit?.bg, `예외(${e.reason})가 더는 맞지 않습니다`).toBe(e.bg);
      expect(hit!.ratio).toBeLessThan(MIN_RATIO);
    }
  });

  it("primary 50단계를 흰 글자와의 대비가 4.5:1에 못 미치는 다른 색으로 바꾸면 실패한다", async () => {
    const theme = readTheme();
    theme.primary["50"] = "#6fd6a5"; // 지금 값(#47c98d)이 아닌 밝은 초록
    const failures = contrastFailures(await contrastPairs(theme));
    expect(failures.map((p) => `${p.mode} ${p.name}`)).toContain("default 기본 버튼 글자 / 채움");
  });

  it("primary 60단계(글자·링크)를 흰 바탕에서 4.5:1에 못 미치게 바꾸면 실패한다", async () => {
    const theme = readTheme();
    theme.primary["60"] = "#47c98d";
    const failures = contrastFailures(await contrastPairs(theme));
    expect(failures.map((p) => `${p.mode} ${p.name}`)).toContain("default 주 색 글자(링크·고른 탭) / 흰 바탕");
  });

  it("대비 계산이 맞다(검은 글자 / 흰 바탕 21:1, 같은 색 1:1)", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#47c98d", "#47c98d")).toBeCloseTo(1, 5);
    expect(contrast("#ffffff", "#47c98d")).toBeCloseTo(2.1, 1);
  });
});
