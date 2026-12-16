import { describe, expect, it } from "vitest";
import { qrMatrix } from "../src/components/qr.js";

const rows = (matrix: boolean[][]) => matrix.map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));

describe("qrMatrix", () => {
  it("'hi'는 판독기로 읽히는 것을 확인해 둔 버전 1 무늬와 같다", () => {
    // 이 무늬는 macOS 판독기(CIDetector)로 'hi'가 읽히는 것을 확인한 값입니다(PR #94 본문).
    expect(rows(qrMatrix("hi"))).toEqual([
      "111111100111101111111",
      "100000100110101000001",
      "101110101101101011101",
      "101110101100101011101",
      "101110101001101011101",
      "100000101100101000001",
      "111111101010101111111",
      "000000001011100000000",
      "101111100000101111100",
      "011101010010100100001",
      "001100110101010011110",
      "111010000100000110100",
      "111010100001010010101",
      "000000001001111001001",
      "111111100010101100010",
      "100000101111111001001",
      "101110101000100100100",
      "101110101110100100100",
      "101110101001010011100",
      "100000100110000110100",
      "111111101011010011110",
    ]);
  });

  it("내용이 길어지면 버전이 올라가고(크기 4칸씩), 세 모서리에 위치 찾기 무늬가 있다", () => {
    const payload = JSON.stringify({ serverUrl: "https://api.example.test", code: "c".repeat(43) });
    const matrix = qrMatrix(payload);
    expect((matrix.length - 17) % 4).toBe(0);
    expect(matrix.length).toBeGreaterThan(21);
    expect(matrix.every((row) => row.length === matrix.length)).toBe(true);
    const n = matrix.length;
    for (const [x, y] of [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ] as const) {
      expect(rows(matrix.slice(y, y + 7).map((row) => row.slice(x, x + 7)))).toEqual(["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"]);
    }
  });

  it("같은 내용은 같은 무늬, 다른 내용은 다른 무늬다", () => {
    expect(rows(qrMatrix("abc"))).toEqual(rows(qrMatrix("abc")));
    expect(rows(qrMatrix("abc"))).not.toEqual(rows(qrMatrix("abd")));
  });

  it("너무 긴 내용은 거절한다", () => {
    expect(() => qrMatrix("x".repeat(700))).toThrow();
  });
});
