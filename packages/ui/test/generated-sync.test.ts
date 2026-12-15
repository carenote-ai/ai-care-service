// 완료 조건 5: 생성물(src/styles/generated/*.css)은 토큰 원본에서만 만듭니다.
// 손으로 고치거나 원본을 바꾸고 `pnpm tokens:build`를 잊으면 이 테스트가 실패합니다.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatePhoneCss } from "../scripts/phone-css.mjs";
import { DETECTOR_COLORS_PATH, GENERATED_FILES, generate, generateDetectorColors, krdsCssDir, readKrdsVarNames } from "../scripts/tokens.mjs";
import { TEXT_SCALES } from "../src/display.js";
import { readTheme, STYLES_DIR, UI_ROOT } from "./css-cascade.js";

describe("생성물", () => {
  const expected = generate(readTheme(), readKrdsVarNames()) as Record<string, string>;

  it.each(GENERATED_FILES)("%s가 tokens/theme.json에서 만든 것과 같다", (name) => {
    const actual = readFileSync(join(STYLES_DIR, "generated", name), "utf8");
    expect(actual, `${name}이 원본과 다릅니다. 손으로 고치지 말고 루트에서 \`pnpm tokens:build\`를 실행하세요.`).toBe(
      expected[name],
    );
  });

  // 폰 값을 넓은 창에도 거는 생성물(돌봄 앱 전용). components.css의 폰 구역을 고치고 다시 만들지 않으면 실패합니다.
  it.each(Object.entries(generatePhoneCss() as Record<string, string>))("%s가 원본의 폰 구역에서 만든 것과 같다", (name, content) => {
    const actual = readFileSync(join(STYLES_DIR, "generated", name), "utf8");
    expect(actual, `${name}이 원본과 다릅니다. 루트에서 \`pnpm tokens:build\`를 실행하세요.`).toBe(content);
    expect(content).not.toContain("\r");
  });

  it("생성물 맨 위에 손으로 고치지 않는다는 표시가 있다", () => {
    for (const name of GENERATED_FILES) expect(expected[name]).toMatch(/^\/\*\n \* 자동 생성 파일입니다\. 손으로 고치지 않습니다\./);
  });

  it("KRDS에 없는 토큰 이름을 쓰면 만들지 않는다", () => {
    const theme = readTheme();
    theme.type.body.pc = "pc-font-size-body-huge";
    expect(() => generate(theme, readKrdsVarNames())).toThrow(/pc-font-size-body-huge/);
  });
});

describe("KRDS 판", () => {
  it("krds-uiux는 1.1.0으로 정확히 고정한다", () => {
    const pkg = JSON.parse(readFileSync(join(STYLES_DIR, "..", "..", "package.json"), "utf8"));
    expect(pkg.dependencies["krds-uiux"]).toBe("1.1.0");
    expect(readTheme().krdsVersion).toBe("1.1.0");
  });

  it("글자 크기 5단계가 KRDS의 --krds-zoom-* 값과 같다", () => {
    const css = readFileSync(join(krdsCssDir(), "component", "output.css"), "utf8");
    const zoom = ["small", "medium", "large", "xlarge", "xxlarge"].map((n) =>
      Number(new RegExp(`--krds-zoom-${n}:\\s*([\\d.]+)`).exec(css)?.[1]),
    );
    expect([...TEXT_SCALES]).toEqual(zoom);
  });
});

// 이슈 #213: 감지 앱(Kotlin)의 색 자원도 같은 원본에서만 만듭니다.
describe("감지 앱 colors.xml", () => {
  const repoRoot = join(UI_ROOT, "..", "..");
  const detectorRes = join(repoRoot, "apps", "detector-android", "app", "src", "main");

  it("tokens/theme.json에서 만든 것과 같다", () => {
    const actual = readFileSync(join(repoRoot, DETECTOR_COLORS_PATH), "utf8");
    expect(actual, "colors.xml이 원본과 다릅니다. 손으로 고치지 말고 루트에서 `pnpm tokens:build`를 실행하세요.").toBe(
      generateDetectorColors(readTheme()),
    );
  });

  it("맨 위에 손으로 고치지 않는다는 표시가 있고 변수 연결(var)이 남지 않는다", () => {
    const xml = generateDetectorColors(readTheme()) as string;
    expect(xml).toMatch(/<!--\n {2}자동 생성 파일입니다\. 손으로 고치지 않습니다\./);
    expect(xml).not.toContain("var(");
    for (const name of ["primary", "primary_pressed", "danger", "warning", "information", "text", "background", "divider"]) {
      expect(xml).toMatch(new RegExp(`<color name="${name}">#[0-9A-F]{6}</color>`));
    }
  });

  it("원본에서 primary를 바꾸면 colors.xml의 primary가 따라 바뀐다", () => {
    const theme = readTheme();
    expect(generateDetectorColors(theme)).toContain('<color name="primary">#47C98D</color>');
    theme.primary["50"] = "#123456";
    expect(generateDetectorColors(theme)).toContain('<color name="primary">#123456</color>');
  });

  it("KRDS에 없는 토큰 이름을 쓰면 만들지 않는다", () => {
    const theme = readTheme();
    theme.detector.primary = "element-not-exists";
    expect(() => generateDetectorColors(theme)).toThrow(/element-not-exists/);
  });

  it("Kotlin 코드와 레이아웃·drawable·테마에 hex 색을 직접 적지 않는다", () => {
    // 6·8자리 hex, 따옴표로 감싼 3·4자리 hex(#651 같은 이슈 번호 주석은 제외), 0xAARRGGBB, Color 상수(TRANSPARENT는 색이 아니라 제외)
    const hex = /#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?\b|(["'])#[0-9A-Fa-f]{3,4}\1|0x[0-9A-Fa-f]{8}\b|Color\.(?:parseColor|WHITE|BLACK|RED|GREEN|BLUE|GRAY|DKGRAY|LTGRAY|YELLOW|CYAN|MAGENTA)\b/;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(join(detectorRes, "kotlin"));
    for (const d of ["layout", "drawable"]) walk(join(detectorRes, "res", d));
    // res/values는 색을 두는 colors*.xml만 빼고 모두 봅니다(styles·themes 등).
    for (const f of readdirSync(join(detectorRes, "res", "values"))) if (!/^colors.*\.xml$/.test(f)) files.push(join(detectorRes, "res", "values", f));
    files.push(join(detectorRes, "AndroidManifest.xml"));
    const offenders = files.filter((f) => /\.(kt|xml)$/.test(f) && hex.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
