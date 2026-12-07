import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App";

afterEach(cleanup);

describe("자리 화면", () => {
  it("packages/ui의 버튼 1개를 보인다", () => {
    render(<App />);
    expect(screen.getByRole("button", { name: "시작하기" })).toBeTruthy();
  });
});
