// 완료 조건 1·2·4: 토큰 원본 한 곳을 바꾸면 KRDS 버튼, 직접 만든 부품, Tailwind 클래스가 함께 바뀌는지,
// Tailwind 간격이 KRDS 초기화에 지워지지 않는지, 선명한 화면과 글자 크기 배율이 맞는지 봅니다.
import { describe, expect, it } from "vitest";
import { Cascade, compileWithTheme, readTheme, remToPx } from "./css-cascade.js";

const CANDIDATES = ["bg-primary", "p-4", "text-body", "rounded-card", "shadow-card"];

/** primary 11단계를 모두 다른 시험용 색으로 바꾼 theme */
function themeWithTestPrimary() {
  const theme = readTheme();
  const steps = Object.keys(theme.primary).filter((k) => !k.startsWith("$"));
  steps.forEach((step, i) => {
    theme.primary[step] = `#a1b2${(i + 16).toString(16).padStart(2, "0")}`;
  });
  return theme;
}

describe("토큰 원본 → 화면", () => {
  it("primary를 바꾸면 KRDS 버튼 채움, 고른 탭 글자, bg-primary가 함께 바뀐다", async () => {
    const original = new Cascade(await compileWithTheme(readTheme(), CANDIDATES));
    const changedTheme = themeWithTestPrimary();
    const changed = new Cascade(await compileWithTheme(changedTheme, CANDIDATES));

    const button = [".krds-btn", ".krds-btn.primary"];
    const tab = [".cn-tab", ".cn-tab[aria-current]"];

    // 지금 값: theme.json primary 50단계(버튼 채움, 고른 탭. 12/14부터 고른 탭도 50단계)
    expect(original.resolve("--krds-button--color-primary-fill", button)).toBe("#47c98d");
    expect(original.resolve("background-color", [".bg-primary"])).toBe("#47c98d");
    expect(original.resolve("color", tab)).toBe("#47c98d");

    // 원본만 바꾼 값
    expect(changed.resolve("--krds-button--color-primary-fill", button)).toBe(changedTheme.primary["50"]);
    expect(changed.resolve("background-color", [".bg-primary"])).toBe(changedTheme.primary["50"]);
    expect(changed.resolve("color", tab)).toBe(changedTheme.primary["50"]);
    // 위험 버튼은 primary를 따라가지 않는다(상태 색은 바꾸지 않음, 문서 4-3)
    const danger = [".krds-btn", ".krds-btn.primary", ".krds-btn.cn-danger"];
    expect(changed.resolve("--krds-button--color-primary-fill", danger)).toBe(
      original.resolve("--krds-button--color-primary-fill", danger),
    );
  });

  it("초점 테두리와 입력의 고른 테두리는 흰 바탕·회색 바탕에서 대비 3:1 이상이다(기본 화면)", async () => {
    const css = new Cascade(await compileWithTheme(readTheme(), CANDIDATES));
    const hex = (value: string) => /#[0-9a-f]{6}/i.exec(value)?.[0] ?? "";
    const outline = hex(css.resolve("--krds-box-shadow-outline", []));
    const inset = hex(css.resolve("--krds-box-shadow-outline-inset", []));
    const input = css.resolve("--krds-input--color-border-active", [".krds-input"]);
    const select = css.resolve("--krds-form-select--color-border-active", [".krds-form-select"]);
    // 주 색 50단계(#47c98d, 2.1:1)가 아니라 글자용 60단계를 씁니다.
    expect([outline, inset, input, select]).toEqual(Array(4).fill(readTheme().primary["60"]));
    const page = css.resolve("--cn-page-gray", []);
    for (const color of [outline, input]) {
      expect(contrast(color, "#ffffff")).toBeGreaterThanOrEqual(3);
      expect(contrast(color, page)).toBeGreaterThanOrEqual(3);
    }
    // 선명한 화면은 KRDS 고대비 값 그대로(주 색을 따라가지 않음)
    expect(hex(css.resolve("--krds-box-shadow-outline", [], true))).not.toBe(outline);
  });

  it("p-4는 16px이고 KRDS 초기화보다 뒤 레이어에 있다, 루트 글자 크기는 62.5%", async () => {
    const css = await compileWithTheme(readTheme(), CANDIDATES);
    const cascade = new Cascade(css);
    // Tailwind가 맨 앞에 더하는 properties 레이어(@property 대체용) 뒤에 우리 순서가 그대로 있다
    expect(cascade.layers().filter((l) => l !== "properties")).toEqual(["theme", "krds", "components", "utilities"]);
    expect(remToPx(cascade.resolve("padding", [".p-4"]).replace(/^calc\((.+) \* 4\)$/, "$1"), 1) * 4).toBe(16);
    expect(cascade.resolve("font-size", ["html"])).toBe("62.5%");
    // KRDS 초기화 규칙(div의 padding: 0)은 krds 레이어 안에만 있어 utilities의 p-4에 진다
    const krdsReset = /@layer krds \{[\s\S]*?\bdiv\b[^{]*\{[^}]*padding: 0/;
    expect(krdsReset.test(css)).toBe(true);
    const unlayered = css.replace(/@layer [a-z]+ \{[\s\S]*?\n\}\n/g, "");
    expect(unlayered).not.toMatch(/\bdiv\b[^{]*\{[^}]*padding: 0/);
  });

  it("Tailwind 기본 팔레트와 기본 글자 크기는 꺼져 있다", async () => {
    const css = await compileWithTheme(readTheme(), ["bg-blue-500", "text-sm", "text-[15px]", "bg-primary"]);
    expect(css).not.toContain(".bg-blue-500");
    expect(css).not.toContain(".text-sm");
    expect(css).toContain(".bg-primary");
  });

  it("선명한 화면에서 직접 만든 부품과 버튼의 색이 high-contrast 토큰으로 바뀐다", async () => {
    const c = new Cascade(await compileWithTheme(readTheme(), CANDIDATES));
    const card = [".cn-card"];
    const light = c.resolve("background", card, false);
    const hc = c.resolve("background", card, true);
    expect(light).not.toBe(hc);
    expect(hc).toBe(c.resolve("--krds-high-contrast-color-surface-white", [".x"], true));
    expect(light).toBe(c.resolve("--krds-light-color-surface-white", [".x"], false));
    expect(c.resolve("box-shadow", card, true)).toBe("none");
    // 버튼은 KRDS가 선명한 화면용 변수로 바꿉니다. 선명한 화면의 primary는 밝은 주 색으로 바꾸기 전 값입니다(theme.json primaryHighContrast).
    expect(c.resolve("--krds-button--color-primary-fill", [".krds-btn", ".krds-btn.primary"], true)).toBe("#27855a");
    // 경고 상자 제목 색은 선명한 화면에서 다른 값
    expect(c.resolve("color", [".cn-alert-title", ".cn-alert.danger .cn-alert-title"], true)).not.toBe(
      c.resolve("color", [".cn-alert-title", ".cn-alert.danger .cn-alert-title"], false),
    );
  });

  it("large 버튼 높이는 rem이라 글자 크기 배율을 따른다 (1배 56px, 1.5배 84px)", async () => {
    const c = new Cascade(await compileWithTheme(readTheme(), CANDIDATES));
    const h = c.resolve("--krds-button--size-height-large", [".krds-btn", ".krds-btn.large"]);
    expect(remToPx(h, 1)).toBe(56);
    expect(remToPx(h, 1.5)).toBe(84);
  });
});

/** WCAG 대비 비율. `#rrggbb` 두 색을 받습니다. */
function contrast(a: string, b: string): number {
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
