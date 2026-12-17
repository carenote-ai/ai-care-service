import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderOfflinePage } from "./offline-page.js";

const template = readFileSync(resolve(__dirname, "../offline/offline.html"), "utf8");
const DRAFT_HOUR = 24;
const HOUR = 60 * 60 * 1000;

describe("내장 연결 실패 화면(CM-090)", () => {
  const theme = JSON.parse(readFileSync(resolve(__dirname, "../../../packages/ui/tokens/theme.json"), "utf8")) as { primary: Record<string, string> };
  const page = renderOfflinePage(template, "https://carenote-ai.cloud", theme.primary["50"]!, DRAFT_HOUR);

  it("명세의 문구와 원격 주소로 가는 다시 시도만 둡니다", () => {
    expect(page).toContain("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.");
    expect(page).toContain('<a href="https://carenote-ai.cloud/">다시 시도</a>');
    expect(page).not.toContain('href="__CARE_APP_REMOTE_URL__"');
  });

  it("서버가 꺼져도 뜨도록 밖에서 받는 파일이 없고, 스크립트는 이 파일 안에만 있습니다", () => {
    expect(page).not.toMatch(/<script[^>]*\ssrc=|<link|<img|src=|url\(|@import/);
    expect(page.match(/<script>/g)).toHaveLength(1);
  });

  it("색을 틀에 직접 쓰지 않고 디자인 토큰의 주 색을 채웁니다", () => {
    expect(template.slice(template.indexOf("<style>"), template.indexOf("</style>"))).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(|\d+px;\s*background/);
    expect(page).toContain(`background: ${theme.primary["50"]};`);
  });

  it("틀에 자리가 없거나 기한이 양의 정수가 아니면 빌드를 멈춥니다", () => {
    expect(() => renderOfflinePage("<html></html>", "https://carenote-ai.cloud", "green", DRAFT_HOUR)).toThrow();
    expect(() => renderOfflinePage(template, "https://carenote-ai.cloud", "green", 0)).toThrow();
    expect(page).not.toContain("__CARE_APP_DRAFT_HOUR__");
  });
});

describe("내장 연결 실패 화면의 임시 저장 안내(#186, F-VLOG-06)", () => {
  const page = renderOfflinePage(template, "https://carenote-ai.cloud", "green", DRAFT_HOUR);

  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  const body = /<body>([\s\S]*?)<script>/.exec(page)![1]!;

  /** 기기 암호화 저장소 플러그인을 흉내 내고 화면 스크립트를 돌린 뒤, 안내가 보이는지 돌려줍니다(시험 환경 jsdom). */
  async function noticeShown(stored: string | null | undefined, options: { plugin?: boolean } = {}) {
    document.body.innerHTML = body;
    const holder = window as unknown as { Capacitor?: unknown };
    holder.Capacitor =
      options.plugin === false
        ? undefined
        : { Plugins: { CareSecureStorage: { get: async ({ key }: { key: string }) => ({ value: key === "visitLogDraft" ? (stored ?? null) : null }) } } };
    try {
      new Function(script)();
      await new Promise((r) => setTimeout(r, 0));
      const notice = document.getElementById("draft-notice")!;
      return { shown: !notice.hidden, text: notice.textContent };
    } finally {
      delete holder.Capacitor;
      document.body.innerHTML = "";
    }
  }

  const draft = (createdAt: number) => JSON.stringify({ createdAt, userId: "u1", visitLogId: null, recipientId: null, fields: { memo: "내용" } });

  it("기한 안의 임시 저장이 있으면 '임시 저장된 내용이 있습니다'가 보이고 내용은 보이지 않는다", async () => {
    const result = await noticeShown(draft(Date.now() - HOUR));
    expect(result.shown).toBe(true);
    expect(result.text).toContain("임시 저장된 내용이 있습니다");
    expect(page).not.toContain("fields");
  });

  it("임시 저장이 없거나, 기한이 지났거나, 읽을 수 없으면 안내가 없다", async () => {
    expect((await noticeShown(null)).shown).toBe(false);
    expect((await noticeShown(draft(Date.now() - DRAFT_HOUR * HOUR))).shown).toBe(false);
    expect((await noticeShown("{깨짐")).shown).toBe(false);
  });

  it("플러그인에 닿지 못하면 안내 없이 문구와 다시 시도만 남는다", async () => {
    expect((await noticeShown(draft(Date.now()), { plugin: false })).shown).toBe(false);
  });
});
