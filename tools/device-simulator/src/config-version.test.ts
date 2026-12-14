import { describe, expect, it } from "vitest";
import { createApiClient, type FetchLike } from "./api.js";
import { chooseConfigVersion } from "./config-version.js";
import { DEFAULT_CONFIG_VERSION } from "./defaults.js";
import { buildFallEvent } from "./events.js";

// 이벤트에 서버의 지금 설정 버전을 싣는다 (#95 검토 지적: 시연 낙상이 CONFIG_VERSION_UNKNOWN으로 119 보류가 되지 않게).
const API_URL = "http://localhost:3000";
const DEVICE_ID = "50000000-0000-4000-8000-000000000003";

function clientWith(respond: (url: string) => { status: number; body: string } | Error) {
  const calls: { url: string; method: string; authorization: string | undefined }[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push({ url: input, method: init.method, authorization: init.headers.Authorization });
    const answer = respond(input);
    if (answer instanceof Error) throw answer;
    return { status: answer.status, text: async () => answer.body };
  };
  return { calls, api: createApiClient({ baseUrl: API_URL, deviceId: DEVICE_ID, token: "test-token", fetch }) };
}

describe("설정 버전 고르기", () => {
  it("--config-version이 없으면 GET /devices/{id}/config의 configVersion을 낙상 이벤트에 싣는다", async () => {
    const { api, calls } = clientWith(() => ({ status: 200, body: JSON.stringify({ data: { configVersion: "a1b2c3d4e5f6" }, meta: { traceId: "t" } }) }));
    const lines: string[] = [];
    const choice = await chooseConfigVersion(api, undefined, (line) => lines.push(line));
    expect(choice).toEqual({ configVersion: "a1b2c3d4e5f6", source: "SERVER" });
    expect(calls).toEqual([{ url: `${API_URL}/api/v1/devices/${DEVICE_ID}/config`, method: "GET", authorization: "Bearer test-token" }]);
    expect(buildFallEvent({ now: new Date(), configVersion: choice.configVersion }).configVersion).toBe("a1b2c3d4e5f6");
    // 토큰은 로그에 남기지 않습니다.
    expect(lines.join("\n")).not.toContain("test-token");
  });

  it("--config-version이 있으면 서버에 묻지 않고 그 값을 쓴다", async () => {
    const { api, calls } = clientWith(() => ({ status: 500, body: "" }));
    expect(await chooseConfigVersion(api, "given-version", () => undefined)).toEqual({ configVersion: "given-version", source: "OPTION" });
    expect(calls).toHaveLength(0);
  });

  it("서버가 설정을 주지 않거나(옛 서버 404·401) 닿지 않으면 기본값을 싣고 경고를 남긴다(시연은 멈추지 않음)", async () => {
    for (const respond of [
      () => ({ status: 404, body: JSON.stringify({ error: { code: "NOT_FOUND" } }) }),
      () => ({ status: 401, body: JSON.stringify({ error: { code: "AUTH_TOKEN_INVALID" } }) }),
      () => ({ status: 200, body: JSON.stringify({ data: {} }) }),
      () => new TypeError("fetch failed"),
    ]) {
      const { api } = clientWith(respond);
      const lines: string[] = [];
      const choice = await chooseConfigVersion(api, undefined, (line) => lines.push(line));
      expect(choice).toEqual({ configVersion: DEFAULT_CONFIG_VERSION, source: "FALLBACK" });
      expect(lines.join("\n")).toContain("점수 불일치");
    }
  });
});
