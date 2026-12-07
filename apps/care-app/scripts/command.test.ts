// @vitest-environment node
import { describe, expect, it } from "vitest";
import { commandSpec } from "./command";

describe("빌드 도우미가 명령을 띄우는 방법 (scripts/android.mjs)", () => {
  it("Windows가 아니면 셸 없이 명령과 인자를 그대로 넘깁니다", () => {
    expect(commandSpec("linux", "pnpm", ["exec", "vite", "build"])).toEqual({ file: "pnpm", args: ["exec", "vite", "build"], shell: false });
    expect(commandSpec("darwin", "./gradlew", ["assembleDebug"])).toEqual({ file: "./gradlew", args: ["assembleDebug"], shell: false });
  });

  it("Windows에서는 pnpm(pnpm.CMD)과 gradlew.bat을 띄울 수 있게 셸로 넘깁니다", () => {
    expect(commandSpec("win32", "pnpm", ["exec", "vite", "build"])).toEqual({ file: 'pnpm "exec" "vite" "build"', args: [], shell: true });
    expect(commandSpec("win32", "gradlew.bat", ["assembleDebug"])).toEqual({ file: 'gradlew.bat "assembleDebug"', args: [], shell: true });
  });

  it("Windows에서 현재 폴더의 배치 파일은 .\\로 부를 수 있습니다(현재 폴더를 찾지 않는 셸 설정에서도 gradlew.bat을 찾음)", () => {
    expect(commandSpec("win32", ".\\gradlew.bat", ["assembleDebug"]).file).toBe('.\\gradlew.bat "assembleDebug"');
    expect(() => commandSpec("win32", "..\\gradlew.bat", [])).toThrow(/명령 이름/);
  });

  it("Windows에서 명령 이름은 따옴표로 감싸지 않습니다(감싸면 pnpm.CMD 안의 %~dp0이 현재 폴더로 풀려 엉뚱한 경로를 찾음)", () => {
    expect(commandSpec("win32", "pnpm", []).file).toBe("pnpm");
    expect(() => commandSpec("win32", "my tool", [])).toThrow(/명령 이름/);
    expect(() => commandSpec("win32", "pnpm&calc", [])).toThrow(/명령 이름/);
  });

  it("Windows 셸이 ^를 지우지 않게 인자를 큰따옴표로 감쌉니다(turbo의 의존 패키지 거르기)", () => {
    const spec = commandSpec("win32", "pnpm", ["exec", "turbo", "run", "build", "--filter=@ai-care/care-app^..."]);
    expect(spec.file).toBe('pnpm "exec" "turbo" "run" "build" "--filter=@ai-care/care-app^..."');
  });

  it("Windows에서 셸이 따로 읽는 글자(큰따옴표, %, 줄바꿈)가 든 인자는 띄우지 않습니다", () => {
    expect(() => commandSpec("win32", "pnpm", ['a"b'])).toThrow(/쓸 수 없는 글자/);
    expect(() => commandSpec("win32", "pnpm", ["%PATH%"])).toThrow(/쓸 수 없는 글자/);
    expect(() => commandSpec("win32", "pnpm", ["a\nb"])).toThrow(/쓸 수 없는 글자/);
  });
});
