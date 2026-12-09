// @vitest-environment node
import { describe, expect, it } from "vitest";
import config from "./vite.config";

// 깊은 주소(`/incidents/1` 등)를 바로 열어도 assets를 `/assets/…`로 불러오도록 웹 빌드 base는 `/`여야 합니다(#382).
describe("빌드 base", () => {
  it("`/`입니다", () => {
    const resolved = typeof config === "function" ? config({ command: "build", mode: "production" }) : config;
    expect((resolved as { base?: string }).base).toBe("/");
  });
});
