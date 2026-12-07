import { describe, expect, it } from "vitest";
import * as pkg from "./index.js";

describe("@ai-care/device-simulator", () => {
  it("자리 표시: 패키지를 불러올 수 있다", () => {
    expect(pkg).toBeDefined();
  });
});
