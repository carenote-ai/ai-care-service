// 완료 조건 5: 생성물(src/styles/generated/*.css)은 토큰 원본에서만 만듭니다.
// 손으로 고치거나 원본을 바꾸고 `pnpm tokens:build`를 잊으면 이 테스트가 실패합니다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatePhoneCss } from "../scripts/phone-css.mjs";
import { GENERATED_FILES, generate, krdsCssDir, readKrdsVarNames } from "../scripts/tokens.mjs";
import { TEXT_SCALES } from "../src/display.js";
import { readTheme, STYLES_DIR } from "./css-cascade.js";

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
