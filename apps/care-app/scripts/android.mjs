/* global process, console */
// care-app Android 셸 빌드 도우미 (이슈 #124). 사용법: apps/care-app/android/README.md
//   node scripts/android.mjs sync   웹 묶음을 만들고 Capacitor 설정을 Android 프로젝트에 복사합니다.
//   node scripts/android.mjs apk    sync 뒤 debug APK를 만듭니다(서명 키를 쓰지 않음).
// 웹 묶음 전에 care-app이 쓰는 저장소 안 패키지(@ai-care/ui 등)를 먼저 빌드합니다.
// 원격 화면 주소와 허용 도메인은 환경변수로 받습니다(capacitor.config.ts). 이 파일은 도구가 있는지 보고 순서대로 부르기만 합니다.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commandSpec } from "./command.ts";
import { renderOfflinePage } from "./offline-page.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = join(appDir, "android");
const repoRoot = resolve(appDir, "..", "..");
const apkPath = join(androidDir, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
const toolGuide = ".claude/dev-env/풀스택_개발환경.md (설치는 사람이 합니다)";

const command = process.argv[2];
if (command !== "sync" && command !== "apk") {
  console.error("사용법: node scripts/android.mjs <sync|apk>");
  process.exit(2);
}

function fail(message) {
  console.error(`\n[실패] ${message}`);
  process.exit(1);
}

function run(label, cmd, args, cwd = appDir) {
  console.log(`\n> ${label}: ${cmd} ${args.join(" ")}`);
  // Windows에서는 pnpm.CMD·gradlew.bat을 셸로 띄웁니다(scripts/command.ts).
  const spec = commandSpec(process.platform, cmd, args);
  const result = spawnSync(spec.file, spec.args, { cwd, stdio: "inherit", env: process.env, shell: spec.shell });
  if (result.error) fail(`${label}을 실행하지 못했습니다: ${result.error.message}`);
  if (result.status !== 0) fail(`${label}이 실패했습니다(종료 코드 ${result.status}).`);
}

/** 이 빌드가 쓸 설정을 먼저 검사해, 값이 틀리면 Capacitor 오류 대신 알아보기 쉬운 문장으로 알려 줍니다. */
async function loadShellModule() {
  try {
    return await import(pathToFileURL(join(appDir, "capacitor.config.ts")).href);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function findJava() {
  const javaHome = process.env.JAVA_HOME;
  if (javaHome && existsSync(join(javaHome, "bin", "java"))) return `JAVA_HOME=${javaHome}`;
  const found = spawnSync("java", ["-version"], { encoding: "utf8" });
  if (found.status === 0) return "PATH의 java";
  return null;
}

function findAndroidSdk() {
  for (const name of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    const value = process.env[name];
    if (value && existsSync(value)) return `${name}=${value}`;
  }
  const localProperties = join(androidDir, "local.properties");
  if (existsSync(localProperties)) {
    const match = /^sdk\.dir=(.+)$/m.exec(readFileSync(localProperties, "utf8"));
    if (match?.[1] && existsSync(match[1].trim())) return `local.properties의 sdk.dir=${match[1].trim()}`;
  }
  return null;
}

const shellModule = await loadShellModule();
const config = shellModule.default;
const demo = process.env.CARE_APP_BUILD_PROFILE === "demo";
console.log(`원격 화면: ${config.server.url}  (프로필: ${demo ? "demo" : "production"})`);
if (config.server.allowNavigation) console.log(`앱 안에서 더 여는 도메인: ${config.server.allowNavigation.join(", ")}`);

if (command === "apk") {
  const missing = [];
  if (!findJava()) missing.push("JDK (JAVA_HOME 또는 PATH의 java)");
  if (!findAndroidSdk()) missing.push("Android SDK (ANDROID_HOME)");
  if (missing.length > 0) fail(`APK를 만들 도구가 없습니다: ${missing.join(", ")}\n  안내: ${toolGuide}`);
}

// 웹 묶음은 저장소 안 패키지의 빌드 결과(dist)를 읽으므로 먼저 빌드합니다(이미 빌드돼 있으면 turbo가 캐시를 씁니다).
run("의존 패키지 빌드", "pnpm", ["exec", "turbo", "run", "build", "--filter=@ai-care/care-app^..."], repoRoot);
// APK에 넣는 내장 화면(긴급 알림을 누르면 여는 앱, 주소 `https://localhost`)은 API를 원격 도메인의 절대 주소로 불러야 합니다(#124).
// 원격 화면(같은 도메인)은 상대 주소 `/api/v1`을 쓰므로, 따로 주지 않았을 때만 원격 주소에서 만듭니다.
process.env.VITE_API_BASE_URL ||= `${config.server.url}/api/v1`;
// 업데이트 안내(`CM-091`)의 APK 받는 주소. 팀이 정한 배포 경로(`/download/care-app/latest.apk`)를 원격 주소에 붙이고, CI 변수로 따로 주면 그대로 씁니다.
process.env.VITE_APP_DOWNLOAD_URL ||= `${config.server.url}/download/care-app/latest.apk`;
run("웹 묶음 만들기", "pnpm", ["exec", "vite", "build"]);
// 내장 연결 실패 화면(CM-090). 웹 묶음 뒤에 써야 vite가 지우지 않습니다.
const theme = JSON.parse(readFileSync(join(repoRoot, "packages", "ui", "tokens", "theme.json"), "utf8"));
const offlinePage = renderOfflinePage(readFileSync(join(appDir, "offline", "offline.html"), "utf8"), config.server.url, theme.primary["50"]);
writeFileSync(join(appDir, "dist", "offline.html"), offlinePage);
run("Android 프로젝트에 복사", "pnpm", ["exec", "cap", "sync", "android"]);
// 긴급 알림을 누르면 원격 주소 없이 APK 안의 웹 묶음으로 여는 설정(`MainActivity`가 읽음, #124). `cap sync`가 assets를 만든 뒤에 씁니다.
const embeddedDir = join(androidDir, "app", "src", "main", "assets", "embedded");
mkdirSync(embeddedDir, { recursive: true });
writeFileSync(
  join(embeddedDir, "capacitor.config.json"),
  `${JSON.stringify(shellModule.createEmbeddedConfig(config), null, 2)}\n`,
);

if (command === "apk") {
  // Windows는 `.\`를 붙입니다. 현재 폴더에서 실행 파일을 찾지 않는 셸 설정(NoDefaultCurrentDirectoryInExePath)에서도 찾게 합니다.
  const gradle = process.platform === "win32" ? ".\\gradlew.bat" : "./gradlew";
  run("debug APK 만들기", gradle, ["assembleDebug"], androidDir);
  if (!existsSync(apkPath)) fail(`빌드는 끝났지만 APK가 ${apkPath}에 없습니다.`);
  const sizeMb = (statSync(apkPath).size / 1024 / 1024).toFixed(1);
  console.log(`\n[완료] ${apkPath} (${sizeMb} MB)`);
  console.log(`설치: adb install -r "${apkPath}"`);
  if (demo) {
    console.log("\n주의: 시연용(demo) APK입니다. 평문(http) 통신과 웹뷰 디버깅이 켜져 있으니 배포하지 않습니다.");
  }
}
