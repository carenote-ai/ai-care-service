// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";

// 설정 파일은 불러오는 순간 환경변수로 기본값을 만들므로, 불러오기 전에 시험용 값을 둡니다.
vi.stubEnv("CARE_APP_BUILD_PROFILE", "demo");
vi.stubEnv("CARE_APP_REMOTE_URL", "http://192.168.0.10:5173");
vi.stubEnv("CARE_APP_ALLOWED_HOSTS", "");

type ShellConfigModule = typeof import("./capacitor.config");
let shell: ShellConfigModule;

beforeAll(async () => {
  shell = await import("./capacitor.config");
});

describe("내장 화면 설정", () => {
  it("원격 주소를 빼고 네이티브 HTTP만 켠다(원격 화면에는 켜지 않는다)", () => {
    const remote = shell.createCapacitorConfig({ CARE_APP_REMOTE_URL: "https://carenote-ai.cloud" });
    const embedded = shell.createEmbeddedConfig(remote);
    expect(embedded.server).toBeUndefined();
    expect(embedded.plugins).toEqual({ CapacitorHttp: { enabled: true } });
    expect(embedded.appId).toBe(remote.appId);
    expect(embedded.android).toEqual(remote.android);
    expect(remote.plugins).toBeUndefined();
  });
});

describe("원격 화면 주소", () => {
  it("운영용은 https 도메인을 받고 끝의 슬래시와 대소문자를 정리합니다", () => {
    expect(shell.parseRemoteUrl("https://CareNote-AI.cloud/", "production")).toBe("https://carenote-ai.cloud");
    expect(shell.parseRemoteUrl(" https://carenote-ai.cloud ", "production")).toBe("https://carenote-ai.cloud");
  });

  it("값이 없으면 어떤 값을 줘야 하는지 알려 줍니다", () => {
    expect(() => shell.parseRemoteUrl(undefined, "production")).toThrow(/CARE_APP_REMOTE_URL/);
    expect(() => shell.parseRemoteUrl("  ", "demo")).toThrow(/CARE_APP_REMOTE_URL/);
  });

  it("운영용은 http를 받지 않습니다", () => {
    expect(() => shell.parseRemoteUrl("http://carenote-ai.cloud", "production")).toThrow(/https/);
    expect(() => shell.parseRemoteUrl("http://192.168.0.10:5173", "production")).toThrow(/https/);
  });

  it("시연용은 같은 Wi-Fi의 주소에만 http를 열어 줍니다", () => {
    expect(shell.parseRemoteUrl("http://192.168.0.10:5173", "demo")).toBe("http://192.168.0.10:5173");
    expect(shell.parseRemoteUrl("http://10.0.2.2:5173", "demo")).toBe("http://10.0.2.2:5173");
    expect(shell.parseRemoteUrl("http://172.20.1.5:5173", "demo")).toBe("http://172.20.1.5:5173");
    expect(shell.parseRemoteUrl("http://dev-pc.local:5173", "demo")).toBe("http://dev-pc.local:5173");
    expect(() => shell.parseRemoteUrl("http://carenote-ai.cloud", "demo")).toThrow(/https/);
    expect(() => shell.parseRemoteUrl("http://172.32.0.1:5173", "demo")).toThrow(/https/);
    expect(() => shell.parseRemoteUrl("http://8.8.8.8", "demo")).toThrow(/https/);
  });

  it("시연용도 https 주소는 어느 도메인이든 받습니다", () => {
    expect(shell.parseRemoteUrl("https://staging.carenote-ai.cloud", "demo")).toBe("https://staging.carenote-ai.cloud");
  });

  it("경로·쿼리·계정이 든 주소와 다른 방식의 주소는 받지 않습니다", () => {
    expect(() => shell.parseRemoteUrl("https://carenote-ai.cloud/app", "production")).toThrow(/도메인/);
    expect(() => shell.parseRemoteUrl("https://carenote-ai.cloud/?a=1", "production")).toThrow(/도메인/);
    expect(() => shell.parseRemoteUrl("https://user:pw@carenote-ai.cloud", "production")).toThrow(/계정/);
    expect(() => shell.parseRemoteUrl("ftp://carenote-ai.cloud", "production")).toThrow(/http/);
    expect(() => shell.parseRemoteUrl("carenote-ai.cloud", "production")).toThrow(/형식/);
  });
});

describe("허용 도메인", () => {
  it("비우면 원격 주소의 도메인만 앱 안에서 엽니다", () => {
    expect(shell.parseAllowedHosts(undefined, "production")).toEqual([]);
    expect(shell.parseAllowedHosts(" , ", "production")).toEqual([]);
  });

  it("쉼표로 나눈 도메인과 *.도메인을 받고 겹침을 지웁니다", () => {
    expect(shell.parseAllowedHosts("a.carenote-ai.cloud, *.carenote-ai.cloud,A.carenote-ai.cloud", "production")).toEqual([
      "a.carenote-ai.cloud",
      "*.carenote-ai.cloud",
    ]);
  });

  it("주소 형식, 포트, 경로, 전체 허용(*)은 받지 않습니다", () => {
    for (const bad of ["https://a.carenote-ai.cloud", "a.carenote-ai.cloud:443", "a.carenote-ai.cloud/x", "*", "*.", "a b.cloud"]) {
      expect(() => shell.parseAllowedHosts(bad, "production")).toThrow(/CARE_APP_ALLOWED_HOSTS/);
    }
  });

  it("운영용은 .cloud처럼 너무 넓은 도메인을 받지 않습니다", () => {
    expect(() => shell.parseAllowedHosts("*.cloud", "production")).toThrow(/도메인 전체/);
    expect(() => shell.parseAllowedHosts("localhost", "production")).toThrow(/도메인 전체/);
    expect(shell.parseAllowedHosts("localhost", "demo")).toEqual(["localhost"]);
  });
});

describe("Capacitor 설정", () => {
  it("운영용: https만 쓰고 웹뷰 디버깅·혼합 콘텐츠를 끕니다", () => {
    const config = shell.createCapacitorConfig({ CARE_APP_BUILD_PROFILE: "production", CARE_APP_REMOTE_URL: "https://carenote-ai.cloud" });
    expect(config.server).toEqual({ url: "https://carenote-ai.cloud", errorPath: "offline.html" });
    expect(config.server?.allowNavigation).toBeUndefined();
    expect(config.android).toEqual({ allowMixedContent: false, webContentsDebuggingEnabled: false });
    expect(config.loggingBehavior).toBe("none");
  });

  it("프로필을 주지 않으면 운영용으로 봅니다", () => {
    expect(() => shell.createCapacitorConfig({ CARE_APP_REMOTE_URL: "http://192.168.0.10:5173" })).toThrow(/https/);
    expect(shell.createCapacitorConfig({ CARE_APP_REMOTE_URL: "https://carenote-ai.cloud" }).android?.webContentsDebuggingEnabled).toBe(false);
  });

  it("시연용: 같은 Wi-Fi의 http 주소를 열고 웹뷰 디버깅을 켭니다", () => {
    const config = shell.createCapacitorConfig({ CARE_APP_BUILD_PROFILE: "demo", CARE_APP_REMOTE_URL: "http://192.168.0.10:5173" });
    expect(config.server?.url).toBe("http://192.168.0.10:5173");
    expect(config.server).not.toHaveProperty("cleartext");
    expect(config.android?.webContentsDebuggingEnabled).toBe(true);
    expect(config.android?.allowMixedContent).toBe(false);
  });

  it("추적되는 network_security_config.xml을 고치지 않도록 cleartext 값을 주지 않습니다", () => {
    for (const profile of ["demo", "production"]) {
      const config = shell.createCapacitorConfig({ CARE_APP_BUILD_PROFILE: profile, CARE_APP_REMOTE_URL: "https://carenote-ai.cloud" });
      expect(config.server).not.toHaveProperty("cleartext");
    }
  });

  it("허용 도메인을 allowNavigation에 넣습니다", () => {
    const config = shell.createCapacitorConfig({
      CARE_APP_REMOTE_URL: "https://carenote-ai.cloud",
      CARE_APP_ALLOWED_HOSTS: "*.carenote-ai.cloud",
    });
    expect(config.server?.allowNavigation).toEqual(["*.carenote-ai.cloud"]);
  });

  it("알 수 없는 프로필 값은 받지 않습니다", () => {
    expect(() => shell.createCapacitorConfig({ CARE_APP_BUILD_PROFILE: "staging", CARE_APP_REMOTE_URL: "https://carenote-ai.cloud" })).toThrow(
      /CARE_APP_BUILD_PROFILE/,
    );
  });

  it("앱 ID는 Android 패키지 이름 규칙에 맞습니다", () => {
    expect(shell.APP_ID).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("불러오기 때 받은 환경변수로 기본 설정을 만듭니다", () => {
    expect(shell.default.server?.url).toBe("http://192.168.0.10:5173");
    expect(shell.default.webDir).toBe("dist");
  });
});
