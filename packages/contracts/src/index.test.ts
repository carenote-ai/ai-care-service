import { describe, expect, it } from "vitest";
import * as contracts from "./index.js";

describe("@ai-care/contracts", () => {
  it("자리 표시: 패키지를 불러올 수 있다", () => {
    expect(contracts).toBeDefined();
  });
});
