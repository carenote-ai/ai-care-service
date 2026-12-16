import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderOfflinePage } from "./offline-page.js";

const template = readFileSync(resolve(__dirname, "../offline/offline.html"), "utf8");

describe("내장 연결 실패 화면(CM-090)", () => {
  const theme = JSON.parse(readFileSync(resolve(__dirname, "../../../packages/ui/tokens/theme.json"), "utf8")) as { primary: Record<string, string> };
  const page = renderOfflinePage(template, "https://carenote-ai.cloud", theme.primary["50"]!);

  it("명세의 문구와 원격 주소로 가는 다시 시도만 둡니다", () => {
    expect(page).toContain("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.");
    expect(page).toContain('<a href="https://carenote-ai.cloud/">다시 시도</a>');
    expect(page).not.toContain('href="__CARE_APP_REMOTE_URL__"');
  });

  it("서버가 꺼져도 뜨도록 밖에서 받는 파일과 스크립트가 없습니다", () => {
    expect(page).not.toMatch(/<script|<link|<img|src=|url\(|@import/);
  });

  it("색을 틀에 직접 쓰지 않고 디자인 토큰의 주 색을 채웁니다", () => {
    expect(template.slice(template.indexOf("<style>"), template.indexOf("</style>"))).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(|\d+px;\s*background/);
    expect(page).toContain(`background: ${theme.primary["50"]};`);
  });

  it("틀에 주소 자리가 없으면 빌드를 멈춥니다", () => {
    expect(() => renderOfflinePage("<html></html>", "https://carenote-ai.cloud", "green")).toThrow();
  });
});
