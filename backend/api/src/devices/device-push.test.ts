import { createLogger } from "@ai-care/shared";
import type { FcmClient, FcmMessage } from "@ai-care/shared/notification";
import { describe, expect, it } from "vitest";
import { readEnv } from "../env.js";
import { createDevicePushFromEnv, DEVICE_FCM_NOT_CONNECTED } from "./device-push.js";

// 이슈 #1004 할 일 3번: 끊긴 감지 폰의 `CHECK_STATE`를 FCM으로 보내고, FCM 설정이 없으면 지금처럼 보내지 않고 기록만 남긴다.

const baseEnv = { DB_URL: "postgres://unused" };
const keyPath = "/secret/path/firebase-key.json";
const token = "fcm-device-test-token";

function capture() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ service: "api", write: (line) => void lines.push(line) }) };
}

function fakeClient() {
  const sent: Array<{ message: FcmMessage; timeoutMs: number }> = [];
  const client: FcmClient = {
    async send(message, options) {
      sent.push({ message, timeoutMs: options.timeoutMs });
      return { ok: true };
    },
  };
  return { sent, client };
}

describe("감지 폰 푸시 발송기 고르기 (#1004)", () => {
  it("PUSH_PROVIDER=fcm이고 키가 맞으면 FCM 데이터 메시지(우선순위 high, 지시만)를 한 번 보낸다", async () => {
    const { lines, logger } = capture();
    const { sent, client } = fakeClient();
    const push = await createDevicePushFromEnv({
      env: readEnv({ ...baseEnv, PUSH_PROVIDER: "fcm", GOOGLE_APPLICATION_CREDENTIALS: keyPath }),
      logger,
      fcmTimeoutSec: 3,
      fileExists: () => true,
      createClient: async () => client,
    });

    const result = await push.send({ token, data: { command: "CHECK_STATE" } });

    expect(result.ok).toBe(true);
    expect(sent).toEqual([{ message: { token, data: { command: "CHECK_STATE" }, android: { priority: "HIGH" } }, timeoutMs: 3000 }]);
    expect(lines.join("\n")).not.toContain(token);
    expect(lines.join("\n")).not.toContain(keyPath);
  });

  it("FCM 설정이 없으면(로컬·시험) 클라이언트를 만들지 않고, 보내지 않음으로 돌려준다", async () => {
    for (const env of [{}, { PUSH_PROVIDER: "" }, { PUSH_PROVIDER: "fake" }, { PUSH_PROVIDER: "fcm" }]) {
      const { lines, logger } = capture();
      let created = 0;
      const push = await createDevicePushFromEnv({
        env: readEnv({ ...baseEnv, ...env }),
        logger,
        fcmTimeoutSec: 3,
        fileExists: () => false,
        createClient: async () => {
          created += 1;
          return fakeClient().client;
        },
      });

      expect(await push.send({ token, data: { command: "CHECK_STATE" } })).toEqual({ ok: false, error: DEVICE_FCM_NOT_CONNECTED });
      expect(created).toBe(0);
      expect(lines.some((line) => JSON.parse(line).key === "PUSH_PROVIDER" || JSON.parse(line).key === "GOOGLE_APPLICATION_CREDENTIALS")).toBe(true);
      expect(lines.join("\n")).not.toContain(token);
    }
  });

  it("키 확인에 실패하면(클라이언트 null) 보내지 않음으로 돌려준다", async () => {
    const { logger } = capture();
    const push = await createDevicePushFromEnv({
      env: readEnv({ ...baseEnv, PUSH_PROVIDER: "fcm", GOOGLE_APPLICATION_CREDENTIALS: keyPath }),
      logger,
      fcmTimeoutSec: 3,
      fileExists: () => true,
      createClient: async () => null,
    });

    expect(await push.send({ token, data: { command: "CHECK_STATE" } })).toEqual({ ok: false, error: DEVICE_FCM_NOT_CONNECTED });
  });
});
