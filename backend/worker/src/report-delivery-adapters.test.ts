import { describe, expect, it, vi } from "vitest";
import { createPdfRenderer } from "./report-delivery-adapters.js";

// 보고서 큐는 여러 건을 한 번에 처리합니다. Chromium은 한 번에 하나만 켜야 정기 워커의 메모리 한도를 넘지 않습니다(#143).

const state = { open: 0, most: 0, calls: 0 };

vi.mock("puppeteer-core", () => ({
  default: {
    launch: async () => {
      state.open += 1;
      state.most = Math.max(state.most, state.open);
      const call = (state.calls += 1);
      return {
        newPage: async () => ({
          setJavaScriptEnabled: async () => undefined,
          setRequestInterception: async () => undefined,
          on: () => undefined,
          setContent: async () => new Promise((resolve) => setTimeout(resolve, 5)),
          pdf: async () => {
            if (call === 2) throw new Error("가짜 PDF 실패");
            return new Uint8Array([call]);
          },
        }),
        close: async () => {
          state.open -= 1;
        },
      };
    },
  },
}));

describe("보고서 PDF 렌더러", () => {
  it("동시에 불러도 브라우저를 하나씩 켜고, 앞 건이 실패해도 다음 건을 만든다", async () => {
    const renderer = createPdfRenderer({ CHROMIUM_PATH: "/fake/chromium" });
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => renderer.render("<p>가상</p>")));
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(state.most).toBe(1);
    expect(state.open).toBe(0);
  });
});
