// 빌드 도우미(scripts/android.mjs)가 명령을 띄우는 방법. 시험: scripts/command.test.ts
// Node는 Windows에서 `.cmd`·`.bat`(pnpm.CMD, gradlew.bat)을 셸 없이 띄우지 못합니다(`spawnSync pnpm ENOENT`).
// 그래서 Windows에서만 명령 한 줄을 만들어 셸로 넘깁니다. 인자는 이 저장소의 도우미가 정한 고정 값뿐이지만,
// 셸이 따로 읽는 글자가 들어오면 실행하지 않고 멈춥니다.

export interface CommandSpec {
  /** `spawnSync`의 첫 인자. Windows에서는 셸에 넘길 명령 한 줄입니다. */
  file: string;
  args: string[];
  shell: boolean;
}

/** 큰따옴표 안에서도 cmd.exe가 따로 읽는 글자(변수 `%`, 따옴표 자체, 줄바꿈) */
const UNSAFE_ON_WINDOWS = /["%\r\n]/;
/** 따옴표 없이 쓸 수 있는 명령 이름(`pnpm`, 현재 폴더의 `.\gradlew.bat` 같은 것) */
const PLAIN_COMMAND = /^(\.\\)?[\w.-]+$/;

export function commandSpec(platform: NodeJS.Platform, cmd: string, args: readonly string[]): CommandSpec {
  if (platform !== "win32") return { file: cmd, args: [...args], shell: false };
  // 명령 이름은 감싸지 않습니다. `"pnpm"`처럼 감싸면 pnpm.CMD 안의 `%~dp0`이 배치 파일 폴더가 아니라
  // 현재 폴더로 풀려, 셈(shim)이 엉뚱한 경로의 pnpm.js를 찾습니다.
  if (!PLAIN_COMMAND.test(cmd)) throw new Error(`Windows 셸로 넘길 명령 이름에 쓸 수 없는 글자가 있습니다: ${JSON.stringify(cmd)}`);
  const unsafe = args.find((arg) => UNSAFE_ON_WINDOWS.test(arg));
  if (unsafe !== undefined) throw new Error(`Windows 셸로 넘길 인자에 쓸 수 없는 글자가 있습니다: ${JSON.stringify(unsafe)}`);
  // 인자는 큰따옴표로 감싸 cmd.exe가 `^`(이스케이프)·공백을 그대로 두게 합니다.
  return { file: [cmd, ...args.map((arg) => `"${arg}"`)].join(" "), args: [], shell: true };
}
