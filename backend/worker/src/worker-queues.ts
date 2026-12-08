import type { QueueName } from "@ai-care/shared/queue";

// 워커 종류 고르기(`WORKER_QUEUES`). 긴급 워커와 정기 워커는 같은 이미지이고 배포만 다릅니다(규약 2장, 인프라 3.17).
// 두 워커는 IAM 역할이 달라, 자기 큐가 아닌 큐를 읽거나 보내면 AccessDenied가 납니다. 그래서 종류마다 읽는 큐와 보내는 큐를 나눕니다.

export const WORKER_QUEUES_KEY = "WORKER_QUEUES";

/** `WORKER_QUEUES`에 넣을 수 있는 값 */
export const WORKER_QUEUES_VALUES = ["emergency", "report"] as const;
export type WorkerQueuesValue = (typeof WORKER_QUEUES_VALUES)[number];

export interface WorkerPlan {
  /** 고른 값. 값이 없으면 `null`(지금 동작: 긴급 큐 + `S3_BUCKET`이 있으면 보고서 큐). */
  mode: WorkerQueuesValue | null;
  /** 긴급 큐 소비자(`PUSH_SEND` FCM 발송, `ESCALATION_TIMER` 체인 타이머·재확인, 119 접수)와 기기 끊김 점검을 켭니다. */
  emergency: boolean;
  /**
   * 보고서 큐 소비자. `optional`은 `S3_BUCKET`이 없으면 경고만 남기고 넘어가며(지금 동작),
   * `required`는 켜지 못하면 워커를 켜지 않습니다(정기 워커가 아무 일도 하지 않은 채 떠 있지 않게).
   */
  report: "off" | "optional" | "required";
  /** 주소가 필요한 큐(받거나 보내는 큐). 이 큐의 주소만 필수입니다. */
  queues: QueueName[];
  /** 아웃박스가 SQS로 보내는 큐. 다른 큐의 행은 API의 재발송이 보냅니다. */
  publishQueues: QueueName[];
}

export type WorkerPlanResult = { ok: true; plan: WorkerPlan } | { ok: false; key: typeof WORKER_QUEUES_KEY; allowed: readonly WorkerQueuesValue[] };

const PLANS: Record<WorkerQueuesValue | "unset", WorkerPlan> = {
  // 값이 없을 때: 지금 동작 그대로입니다(로컬·시험·시연 스크립트가 바뀌지 않게).
  unset: { mode: null, emergency: true, report: "optional", queues: ["EMERGENCY", "REPORT"], publishQueues: ["EMERGENCY", "REPORT"] },
  // 긴급 워커(`worker-emergency`): 긴급 큐 받기·지우기·보내기만 합니다.
  emergency: { mode: "emergency", emergency: true, report: "off", queues: ["EMERGENCY"], publishQueues: ["EMERGENCY"] },
  // 정기 워커(`worker-regular`): 보고서 큐 받기·지우기만 합니다. SQS로 보내는 권한이 없어 아웃박스는 보내지 않습니다.
  report: { mode: "report", emergency: false, report: "required", queues: ["REPORT"], publishQueues: [] },
};

/** `WORKER_QUEUES` 값을 읽어 켤 것을 정합니다. 앞뒤 공백은 무시하고, 빈 값은 값이 없는 것으로 봅니다. 그 밖의 값은 실패입니다. */
export function resolveWorkerPlan(env: NodeJS.ProcessEnv = process.env): WorkerPlanResult {
  const raw = env[WORKER_QUEUES_KEY]?.trim();
  if (!raw) {
    return { ok: true, plan: clonePlan(PLANS.unset) };
  }
  const value = WORKER_QUEUES_VALUES.find((candidate) => candidate === raw);
  if (!value) {
    return { ok: false, key: WORKER_QUEUES_KEY, allowed: WORKER_QUEUES_VALUES };
  }
  return { ok: true, plan: clonePlan(PLANS[value]) };
}

function clonePlan(plan: WorkerPlan): WorkerPlan {
  return { ...plan, queues: [...plan.queues], publishQueues: [...plan.publishQueues] };
}
