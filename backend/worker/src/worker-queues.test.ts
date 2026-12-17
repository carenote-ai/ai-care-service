import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSqsEnv } from "@ai-care/shared/queue";
import { resolveWorkerPlan, WORKER_QUEUES_VALUES, type WorkerPlan } from "./worker-queues.js";

// 같은 이미지로 긴급 워커와 정기 워커를 나눠 띄웁니다(`WORKER_QUEUES`, 인프라 3.17 IAM 역할 분리).

const EMERGENCY_URL = "http://localhost:9324/000000000000/ai-care-emergency";
const REPORT_URL = "http://localhost:9324/000000000000/ai-care-report";
const mainSource = readFileSync(new URL("./main.ts", import.meta.url), "utf8");

function planOf(value: string | undefined): WorkerPlan {
  const result = resolveWorkerPlan(value === undefined ? {} : { WORKER_QUEUES: value });
  if (!result.ok) {
    throw new Error("시작할 수 있어야 합니다");
  }
  return result.plan;
}

describe("WORKER_QUEUES 해석", () => {
  it("값이 없거나 비어 있으면 지금 동작: 긴급 큐 + (S3_BUCKET이 있으면) 보고서 큐, 두 큐 주소 필수, 두 큐로 보냄", () => {
    for (const value of [undefined, "", "  "]) {
      expect(planOf(value)).toEqual({
        mode: null,
        emergency: true,
        report: "optional",
        queues: ["EMERGENCY", "REPORT"],
        publishQueues: ["EMERGENCY", "REPORT"],
      });
    }
  });

  it("emergency: 긴급 큐만 읽고 긴급 큐로만 보내며 보고서 소비자는 켜지 않는다", () => {
    expect(planOf("emergency")).toEqual({ mode: "emergency", emergency: true, report: "off", queues: ["EMERGENCY"], publishQueues: ["EMERGENCY"] });
  });

  it("report: 보고서 큐만 읽고 긴급 쪽 일(체인·FCM·119·기기 끊김 점검)은 켜지 않으며 SQS로 보내지 않는다", () => {
    expect(planOf("report")).toEqual({ mode: "report", emergency: false, report: "required", queues: ["REPORT"], publishQueues: [] });
    expect(planOf(" report ").mode).toBe("report");
  });

  it("그 밖의 값이면 실패하고 키 이름과 허용값만 돌려준다(값은 돌려주지 않음)", () => {
    for (const value of ["regular", "REPORT", "emergency,report", "all"]) {
      const result = resolveWorkerPlan({ WORKER_QUEUES: value });
      expect(result).toEqual({ ok: false, key: "WORKER_QUEUES", allowed: WORKER_QUEUES_VALUES });
    }
  });

  it("보내는 큐는 언제나 읽는 큐 안에 있다", () => {
    for (const value of [undefined, ...WORKER_QUEUES_VALUES]) {
      const plan = planOf(value);
      expect(plan.publishQueues.every((queue) => plan.queues.includes(queue))).toBe(true);
    }
  });
});

describe("종류별 필수 환경변수(큐 주소)", () => {
  it("report인데 긴급 큐 주소가 없어도 시작할 수 있다", () => {
    expect(() => readSqsEnv({ SQS_REPORT_QUEUE_URL: REPORT_URL }, planOf("report").queues)).not.toThrow();
  });

  it("report인데 보고서 큐 주소가 없으면 실패한다", () => {
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: EMERGENCY_URL }, planOf("report").queues)).toThrow("SQS_REPORT_QUEUE_URL");
  });

  it("emergency인데 긴급 큐 주소가 없으면 실패한다", () => {
    expect(() => readSqsEnv({ SQS_REPORT_QUEUE_URL: REPORT_URL }, planOf("emergency").queues)).toThrow("SQS_EMERGENCY_QUEUE_URL");
  });

  it("emergency는 보고서 큐 주소 없이 시작할 수 있다", () => {
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: EMERGENCY_URL }, planOf("emergency").queues)).not.toThrow();
  });

  it("값이 없으면 지금처럼 두 큐 주소가 모두 필요하다", () => {
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: EMERGENCY_URL }, planOf(undefined).queues)).toThrow("SQS_REPORT_QUEUE_URL");
    expect(() => readSqsEnv({ SQS_EMERGENCY_QUEUE_URL: EMERGENCY_URL, SQS_REPORT_QUEUE_URL: REPORT_URL }, planOf(undefined).queues)).not.toThrow();
  });
});

describe("main.ts가 종류에 따라 켠다", () => {
  it("아웃박스에 종류의 큐·보내는 큐를 넘기고, 발행 실패 넘김(다음 단계 넘김)은 긴급 쪽에서만 건다", () => {
    expect(mainSource).toContain("queues: plan.queues,");
    expect(mainSource).toContain("publishQueues: plan.publishQueues,");
    expect(mainSource).toMatch(/\.\.\.\(plan\.emergency\s*\?\s*\{ onPublishExhausted: createTimerScheduleFailureHook/);
  });

  it("긴급 큐 소비자·기기 끊김 점검·119는 plan.emergency일 때만 켜는 함수 안에 있다", () => {
    expect(mainSource).toContain("const emergencyPart = plan.emergency ? await startEmergencyPart() : null;");
    const body = mainSource.slice(mainSource.indexOf("async function startEmergencyPart("));
    for (const part of ["startQueueConsumer(", "startOfflineDetector(", "createEmergencyCallFromEnv(", "createRecheckRequester("]) {
      expect(body).toContain(part);
      expect(mainSource.indexOf(part)).toBeGreaterThan(mainSource.indexOf("async function startEmergencyPart("));
    }
  });

  it("발송기(FCM)는 긴급 큐나 보고서 큐를 다루면 만든다(일반 채널 `PUSH_SEND`, #98)", () => {
    expect(mainSource).toContain('const push = plan.emergency || plan.report !== "off" ? await createPushParts() : null;');
    expect(mainSource).toContain("createVerifiedGoogleFcmClient(");
  });

  it("보고서 소비자는 plan.report가 off가 아닐 때만 켜고, report(required)에서 켜지 못하면 워커를 켜지 않는다", () => {
    expect(mainSource).toContain('if (plan.report !== "off") {');
    expect(mainSource).toMatch(/if \(!reportConsumer && plan\.report === "required"\) \{[\s\S]*?process\.exit\(1\);/);
  });

  it("헬스 서버는 종류와 관계없이 켠다", () => {
    const healthAt = mainSource.indexOf("startHealthServer({");
    expect(healthAt).toBeGreaterThan(0);
    expect(healthAt).toBeLessThan(mainSource.indexOf("async function startEmergencyPart("));
  });
});
