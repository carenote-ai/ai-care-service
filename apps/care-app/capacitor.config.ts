// care-app 네이티브 셸(Capacitor) 설정 (이슈 #124, 명세 F-OPS-07).
//
// 셸은 웹 화면을 원격 주소로 불러옵니다(결정 `006` D6). 주소와 허용 도메인은 코드에 쓰지 않고 빌드 때 환경변수로 받습니다.
// `cap sync`가 이 값을 `android/app/src/main/assets/capacitor.config.json`에 복사해 APK에 넣으므로 주소를 바꾸면 다시 빌드해야 합니다.
//
// 이 파일은 Capacitor CLI가 TypeScript 5(변환 후 require)와 7(Node 기본 변환 후 import)에서 다르게 읽습니다.
// 어느 쪽에서도 읽히도록 다른 파일을 가져오지 않고 한 파일에 둡니다.
import type { CapacitorConfig } from "@capacitor/cli";

/** 시연용(`demo`)은 같은 Wi-Fi의 개발 PC 같은 로컬 주소를 허용합니다. 운영용(`production`)은 https만 허용합니다. */
export type ShellProfile = "demo" | "production";

export interface ShellEnv {
  /** `demo` 또는 `production`. 비우면 `production`입니다. */
  CARE_APP_BUILD_PROFILE?: string | undefined;
  /** 원격 화면 주소(도메인까지만). 예: 운영 `https://carenote-ai.cloud`, 시연 `http://192.168.0.10:5173` */
  CARE_APP_REMOTE_URL?: string | undefined;
  /** 앱 안에서 더 열어 줄 도메인(쉼표로 나눔, `*.도메인` 가능). 비우면 원격 주소의 도메인만 앱 안에서 엽니다. */
  CARE_APP_ALLOWED_HOSTS?: string | undefined;
}

/**
 * 앱 ID(Android `applicationId`). 명세에 정한 값이 없어 도메인(`carenote-ai.cloud`)을 거꾸로 적되 하이픈이 안 되므로 뺀 값입니다.
 * 배포한 뒤에는 바꾸면 덮어 설치되지 않으니 첫 배포 전에 팀이 확인합니다.
 */
export const APP_ID = "cloud.carenoteai.care";
export const APP_NAME = "돌봄노트";

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export function parseProfile(raw: string | undefined): ShellProfile {
  const value = (raw ?? "").trim();
  if (value === "") return "production";
  if (value === "demo" || value === "production") return value;
  throw new Error(`CARE_APP_BUILD_PROFILE은 demo 또는 production이어야 합니다. 받은 값: ${value}`);
}

/** 같은 기기, 같은 Wi-Fi(사설망)로만 닿는 주소인지. 시연용 빌드가 http를 열어 줄 수 있는 범위입니다. */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host.endsWith(".local") || host.endsWith(".localhost")) return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** 원격 화면 주소를 검사해 `scheme://host[:port]` 형태로 돌려줍니다. */
export function parseRemoteUrl(raw: string | undefined, profile: ShellProfile): string {
  const value = (raw ?? "").trim();
  if (value === "") {
    throw new Error(
      "CARE_APP_REMOTE_URL이 비어 있습니다. 원격 화면 주소를 빌드 값으로 주세요. 운영: https://carenote-ai.cloud, 시연: http://<개발 PC의 같은 Wi-Fi 주소>:5173",
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`CARE_APP_REMOTE_URL이 주소 형식이 아닙니다: ${value}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`CARE_APP_REMOTE_URL은 http 또는 https 주소여야 합니다: ${value}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("CARE_APP_REMOTE_URL에 계정 정보를 넣을 수 없습니다.");
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    throw new Error(`CARE_APP_REMOTE_URL은 도메인(과 포트)까지만 적습니다. 경로·쿼리·해시는 뺍니다: ${value}`);
  }
  if (url.protocol === "http:") {
    if (profile === "production") {
      throw new Error(`운영용(production) 빌드는 https 주소만 받습니다: ${value}`);
    }
    if (!isLocalNetworkHost(url.hostname)) {
      throw new Error(
        `시연용(demo) 빌드도 http는 같은 기기·같은 Wi-Fi 주소(localhost, 사설 IP, .local)에만 씁니다. 그 밖에는 https를 쓰세요: ${value}`,
      );
    }
  }
  return url.origin;
}

/** 앱 안에서 더 열어 줄 도메인 목록을 검사합니다. 원격 주소의 도메인은 Capacitor가 자동으로 열어 주므로 여기에 적지 않아도 됩니다. */
export function parseAllowedHosts(raw: string | undefined, profile: ShellProfile): string[] {
  const hosts = (raw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "");
  for (const host of hosts) {
    if (!HOST_PATTERN.test(host)) {
      throw new Error(`CARE_APP_ALLOWED_HOSTS의 항목이 도메인 형식이 아닙니다(주소 앞부분 http://, 포트, 경로는 뺍니다): ${host}`);
    }
    const labels = host.replace(/^\*\./, "").split(".");
    if (profile === "production" && labels.length < 2) {
      throw new Error(`CARE_APP_ALLOWED_HOSTS는 도메인 전체를 적습니다(예: *.carenote-ai.cloud): ${host}`);
    }
  }
  return [...new Set(hosts)];
}

export function createCapacitorConfig(env: ShellEnv): CapacitorConfig {
  const profile = parseProfile(env.CARE_APP_BUILD_PROFILE);
  const url = parseRemoteUrl(env.CARE_APP_REMOTE_URL, profile);
  const allowedHosts = parseAllowedHosts(env.CARE_APP_ALLOWED_HOSTS, profile);
  const isDemo = profile === "demo";

  return {
    appId: APP_ID,
    appName: APP_NAME,
    // 화면은 원격 주소에서 받습니다. APK에 넣은 이 묶음에서는 연결 실패 화면(`offline.html`)만 씁니다. `cap sync`가 index.html도 요구합니다.
    webDir: "dist",
    loggingBehavior: isDemo ? "debug" : "none",
    server: {
      url,
      // 원격 화면을 불러오지 못하면(서버 꺼짐, 5xx) 내장 `CM-090`을 띄웁니다. 이 파일은 `scripts/android.mjs`가 만듭니다(#124).
      errorPath: "offline.html",
      // `cleartext`는 주지 않습니다. 켜면 CLI가 추적되는 `network_security_config.xml`을 고쳐 평문 허용이 커밋에 섞입니다.
      // 시연용 http는 `android/app/src/debug/`의 설정(debug 빌드에만 합쳐짐)이 열어 주고, release 빌드는 항상 평문을 막습니다.
      // 원격 주소의 도메인 말고 앱 안에서 더 열 도메인. 여기 적힌 도메인도 앱의 네이티브 기능에 닿으므로 비워 두는 것이 기본입니다.
      ...(allowedHosts.length > 0 ? { allowNavigation: allowedHosts } : {}),
    },
    android: {
      // 시연용이 아니면 웹뷰 디버깅과 혼합 콘텐츠를 열지 않습니다.
      allowMixedContent: false,
      webContentsDebuggingEnabled: isDemo,
    },
  };
}

/**
 * 긴급 알림을 눌러 열 내장 화면의 설정(#124). 원격 주소(`server`)를 빼면 APK 안의 웹 묶음이 `https://localhost`에서 열립니다.
 * 이 화면은 API를 다른 출처(서버 주소)로 부르는데 서버에는 CORS를 열지 않으므로, `fetch`를 네이티브 HTTP로 보내는 `CapacitorHttp`를 켭니다.
 * 원격 화면에는 켜지 않습니다(같은 출처라 필요 없고, 브라우저의 쿠키·CORS 동작을 바꾸지 않기 위해).
 */
export function createEmbeddedConfig(config: CapacitorConfig): CapacitorConfig {
  const embedded: CapacitorConfig = { ...config, plugins: { ...config.plugins, CapacitorHttp: { enabled: true } } };
  delete embedded.server;
  return embedded;
}

export default createCapacitorConfig(process.env);
