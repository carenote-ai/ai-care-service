// 테스트 도우미: CSS 진입 파일을 Tailwind로 컴파일하고, CSS 변수가 최종 값으로 무엇이 되는지 계산합니다.
// 브라우저 없이 "토큰 원본 → KRDS 변수 → 부품·Tailwind 클래스"의 연결을 확인하려는 것입니다.
// 레이어 순서와 선택자 우선순위를 따지되, @media 안의 규칙(폰 화면 값)은 보지 않습니다(PC 너비 기준).

import { compile } from "@tailwindcss/node";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type AtRule, type Container, type Rule } from "postcss";
import { generate, readKrdsVarNames } from "../scripts/tokens.mjs";

export const UI_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const STYLES_DIR = join(UI_ROOT, "src", "styles");

// theme.json은 깊이가 제각각인 JSON이라 테스트에서는 느슨한 타입으로 다룹니다.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Theme = Record<string, any>;

export function readTheme(): Theme {
  return JSON.parse(readFileSync(join(UI_ROOT, "tokens", "theme.json"), "utf8"));
}

/** theme.json 내용으로 생성물을 만들어 임시 폴더에 쓰고, 진입 파일을 그 생성물로 컴파일합니다. */
export async function compileWithTheme(theme: Theme, candidates: string[]): Promise<string> {
  const files = generate(theme, readKrdsVarNames()) as Record<string, string>;
  const tmp = mkdtempSync(join(tmpdir(), "cn-ui-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(tmp, name), content);
  const entry = join(STYLES_DIR, "index.css");
  const compiler = await compile(readFileSync(entry, "utf8"), {
    base: STYLES_DIR,
    from: entry,
    onDependency: () => {},
    customCssResolver: async (id: string) => (id.startsWith("./generated/") ? join(tmp, id.slice("./generated/".length)) : undefined),
  });
  return compiler.build(candidates);
}

type Decl = { prop: string; value: string; layer: number; spec: number; order: number };

/** 선택자 우선순위(단순 계산: id·class·속성·가상 클래스 수) */
function specificity(selector: string): number {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) ?? []).length;
  const types = (selector.replace(/\[[^\]]+\]|[.#:][\w-]+/g, " ").match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 10000 + classes * 100 + types;
}

export class Cascade {
  private readonly layerOrder: string[] = [];
  private readonly rules: Array<{ selectors: string[]; decls: Decl[] }> = [];

  constructor(css: string) {
    const root = postcss.parse(css);
    let order = 0;
    const walk = (node: Container, layer: string | null) => {
      node.each((child) => {
        if (child.type === "atrule") {
          const at = child as AtRule;
          if (at.name === "layer" && !at.nodes) {
            for (const name of at.params.split(",").map((s) => s.trim())) {
              if (!this.layerOrder.includes(name)) this.layerOrder.push(name);
            }
            return;
          }
          if (at.name === "layer") {
            const name = at.params.trim();
            if (!this.layerOrder.includes(name)) this.layerOrder.push(name);
            walk(at, name);
            return;
          }
          if (at.name === "media" || at.name === "supports" || at.name === "font-face") return;
          if (at.nodes) walk(at, layer);
          return;
        }
        if (child.type !== "rule") return;
        const rule = child as Rule;
        const layerIdx = layer === null ? Number.MAX_SAFE_INTEGER : this.layerOrder.indexOf(layer);
        const selectors = rule.selectors.map((s) => s.trim().replace(/\s+/g, " ").replace(/"/g, ""));
        const decls: Decl[] = [];
        rule.walkDecls((d) => {
          if (d.parent !== rule) return;
          decls.push({ prop: d.prop, value: d.value, layer: layerIdx, spec: 0, order: order++ });
        });
        this.rules.push({ selectors, decls });
      });
    };
    walk(root, null);
  }

  /** 레이어 이름의 순서 (CSS 맨 앞의 @layer 선언) */
  layers(): string[] {
    return [...this.layerOrder];
  }

  /** 주어진 선택자들 가운데 하나에 걸린 선언 중 이기는 것 */
  private winner(prop: string, selectors: string[]): string | undefined {
    let best: Decl | undefined;
    for (const rule of this.rules) {
      const matched = rule.selectors.filter((s) => selectors.includes(s));
      if (matched.length === 0) continue;
      const spec = Math.max(...matched.map(specificity));
      for (const d of rule.decls) {
        if (d.prop !== prop) continue;
        const cand = { ...d, spec };
        if (
          !best ||
          cand.layer > best.layer ||
          (cand.layer === best.layer && (cand.spec > best.spec || (cand.spec === best.spec && cand.order > best.order)))
        ) {
          best = cand;
        }
      }
    }
    return best?.value;
  }

  /**
   * 요소의 속성 값을 var()까지 풀어 돌려줍니다.
   * @param elementSelectors 요소에 걸리는 선택자들(예: [".krds-btn", ".krds-btn.primary"])
   * @param highContrast 루트에 data-krds-mode="high-contrast"가 붙은 상태인지
   */
  resolve(prop: string, elementSelectors: string[], highContrast = false): string {
    const rootSel = [":root", "html"];
    if (highContrast) rootSel.push(":root[data-krds-mode=high-contrast]", "[data-krds-mode=high-contrast]");
    const elSel = highContrast
      ? [...elementSelectors, ...elementSelectors.map((s) => `[data-krds-mode=high-contrast] ${s}`), ...elementSelectors.map((s) => `:root[data-krds-mode=high-contrast] ${s}`)]
      : elementSelectors;
    const lookupVar = (name: string, onElement: boolean): string | undefined =>
      (onElement ? this.winner(name, elSel) : undefined) ?? this.winner(name, rootSel);
    const expand = (value: string, onElement: boolean, depth: number): string => {
      if (depth > 40) throw new Error(`var() 순환: ${value}`);
      return value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (_m, name: string, fallback?: string) => {
        const found = lookupVar(name, onElement);
        if (found === undefined) {
          if (fallback !== undefined) return expand(fallback, onElement, depth + 1);
          throw new Error(`정의되지 않은 변수: ${name}`);
        }
        // 요소에서 정의된 변수라도 그 값 안의 변수는 같은 요소에서 다시 찾습니다(상속 포함).
        return expand(found, onElement, depth + 1);
      });
    };
    const raw = this.winner(prop, elSel) ?? this.winner(prop, rootSel);
    if (raw === undefined) throw new Error(`${elementSelectors.join(", ")}에 ${prop}가 없습니다`);
    let out = raw;
    for (let i = 0; i < 40 && out.includes("var("); i++) out = expand(out, true, 0);
    return out.trim();
  }
}

/** "5.6rem" → px (루트 글자 크기 62.5%, 브라우저 기본 16px, 배율 scale) */
export function remToPx(value: string, scale = 1): number {
  const m = /^(-?[\d.]+)rem$/.exec(value.trim());
  if (!m) throw new Error(`rem 값이 아닙니다: ${value}`);
  return Number(m[1]) * 16 * 0.625 * scale;
}
