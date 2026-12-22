import type { EmergencyCallTrigger, EscalationPhase, IncidentStatus, Step } from "@ai-care/contracts";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { AuditFallbackInfo } from "../audit/fallback.js";
import { withEmergencyAudit } from "../audit/fallback.js";
import type { AuditLog } from "../audit/log.js";
import type { DetectionConfig } from "../config/schema.js";
import type { FieldCipher } from "../crypto/field-cipher.js";
import { CLOSED_INCIDENT_STATUSES, emergencyCalls, guardians, incidentActions, incidents, notifications, recipientAssignments, recipients } from "../db/schema/index.js";
import type { IncidentRow } from "../escalation/phase-registry.js";
import { dbNow } from "../escalation/timers.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { INCIDENT_NOTIFICATION_TYPES, renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import { requestNoResponseNotifications } from "../notification/no-response.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { DbExecutor, Outbox, OutboxContext } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { adminCallLink, renderMock119Message } from "./message.js";
import type { Mock119SendResult, Mock119Transport } from "./webhook.js";

// 119 접수 공통 함수 (명세 03 F-ESC-03 5번 처리 순서 2~5단계, F-ESC-07, 이슈 #104).
// API 서버, 긴급 워커, DLQ 처리기가 같은 함수를 부릅니다. 담당자가 고른 `CALL_119`(#108)도 접수 기록과 호출만 이 함수를 씁니다(상태 전이는 부르는 쪽).
//
//   1단계(상한 확인): `gate` 자리. #105의 `createCallCapGate`(하루 상한·점수 불일치 → 119 보류, 시스템 전체 상한 → 미룸)를 끼웁니다.
//   2단계: 조건부 업데이트 `NOTIFYING_2ND` → `ESCALATED_119`. 바뀐 행이 없으면 끝납니다(두 번 불러도 한 번).
//          닫힌 사건(`RESOLVED`·`DISMISSED`)은 부르는 쪽이 `isClosedAllowed`를 넘긴 `RESOLVED`만 받습니다(담당자의 `CALL_119`, 출동 확인 끝의 119. 기본은 거부, #291).
//          허용된 `RESOLVED` 사건과 도움 요청(만들 때 이미 `ESCALATED_119`)은 상태를 그대로 두고 3단계부터 합니다.
//   3단계: 접수 기록(`emergency_calls`, 사건당 1건) + 신고 내용 암호화 → Discord 119 채널 호출. 주소 복호화는 이 함수 안에서만 하고 감사 로그 주체는 "시스템"입니다.
//   4단계: 접수 결과를 받은 뒤에만 "119 신고됨(모의)"을 보냅니다. 접수되지 않으면 `EMERGENCY_CALL_FAILED`를 담당자와 보호자에게 보내고,
//          운영 알림을 한 번 보내며, 사건 상태는 `ESCALATED_119`로 두고 다음 동작을 `CALL_RETRY`로 둡니다. DLQ로 보내지 않습니다.
//   5단계: 로그(사건 ID·추적 ID·사유·시도 횟수. 개인정보 없음).
//
// DB 잠금과 외부 호출을 한 트랜잭션에 묶지 않습니다(호출은 최대 22초가 걸립니다). 두 단계로 나눕니다:
//   (가) 트랜잭션: 사건 잠금 → 2단계 → 기록 → 커밋.  (나) 커밋 뒤: 호출 → 트랜잭션: 결과·알림·다음 동작 → 커밋.
// (가)와 (나) 사이에 프로그램이 멈춰도 사건에 다음 동작 `CALL_RETRY`가 저장돼 있어 주기 점검(#107)이 접수만 다시 시도합니다.
// 사건이 이미 `RESOLVED`인 담당자의 119 신고(`MANUAL`)는 `CALL_RETRY` 칸을 쓰지 않습니다(그 칸은 출동 확인과 나눠 쓰지 않음, #292).
// 그 접수는 사건 상태가 아니라 접수 기록으로 찾습니다: `listUnacceptedEmergencyCalls()`가 접수되지 않은 기록을 돌려주면 주기 점검(#107)이 `retryAcceptance()`를 부르고,
// 같은 요청 ID 재전송도 `report()`가 `ALREADY_REPORTED`로 끝난 뒤 `retryAcceptance()`를 이어 부릅니다(`actions.service.ts`).
// 다만 접수를 다시 시도하는 것은 "재시도해도 되는 기록"(`retryableCall()`)뿐입니다: 닫히지 않은 사건이거나, `RESOLVED` 사건에서 닫은 뒤 허용된 접수
// (담당자 `CALL_119` 조치가 있음, 또는 사건을 닫은 뒤에 만든 접수 기록 = #135 출동 확인 끝의 119)입니다. 자동 119가 실패한 뒤 담당자가 현장 대응·오탐으로 닫은 사건은
// 대상이 아닙니다(F-INC-03 완료 조건 1, 주기 점검 "종료된 사건: 대상이 아님", #291). 조회와 `retryAcceptance()`가 같은 조건을 씁니다.
// 웹훅이 모두 실패한 기록도 `sent_at`이 끝난 시각이라 그 뒤 `inFlightSec` 동안은 호출 중으로 봅니다. 그 사이 같은 요청 ID 재전송은 접수를 잇지 않고(호출이 두 번 나가지 않게),
// 그 뒤는 재전송이나 주기 점검(#107)이 잇습니다.

/**
 * 긴급 큐의 메시지 가시성(초). 명세 F-ESC-07 4번의 30초이고 인프라(`infra/terraform/persistent/sqs.tf`, 로컬 `elasticmq.conf`)가 정합니다.
 * 설정 파일에 키가 없어 값을 코드에 둡니다(키를 지어내지 않음). 키를 둘지는 PR 본문 "확인이 필요한 점"에 적었습니다.
 */
export const EMERGENCY_QUEUE_VISIBILITY_SEC = 30;

export interface EmergencyCallPolicy {
  /** 처음 포함해 보내 보는 횟수 (`alert.send_retry_count`) */
  attempts: number;
  /** 시도 사이의 대기(초) (`alert.send_retry_delays_sec`). 길이는 `attempts - 1` */
  delaysSec: readonly number[];
  /** 한 번 부르는 제한시간(초) (`alert.mock119_timeout_sec`) */
  timeoutSec: number;
  /** 긴급 큐 가시성(초). 이 안에 호출이 끝나야 같은 메시지를 다른 워커가 다시 집지 않습니다. */
  visibilitySec: number;
}

/** 숫자는 설정 파일에서만 읽습니다. 가시성만 설정 키가 없어 상수입니다. */
export function emergencyCallPolicyFromConfig(config: Pick<DetectionConfig, "alert">): EmergencyCallPolicy {
  return {
    attempts: config.alert.send_retry_count,
    delaysSec: config.alert.send_retry_delays_sec,
    timeoutSec: config.alert.mock119_timeout_sec,
    visibilitySec: EMERGENCY_QUEUE_VISIBILITY_SEC,
  };
}

/** 모두 실패할 때까지 걸리는 최대 시간(초): 시도마다 제한시간 + 시도 사이 대기. 22초가 나와야 합니다(5 + 2 + 5 + 5 + 5). */
export function worstCaseCallSec(policy: EmergencyCallPolicy): number {
  return policy.attempts * policy.timeoutSec + policy.delaysSec.reduce((sum, sec) => sum + sec, 0);
}

/** 이전 호출이 아직 돌고 있다고 보는 시간(초): 가시성 + 429 대기 뒤 마지막 시도의 제한시간. `claim()`과 `listUnacceptedEmergencyCalls()`가 같은 값을 씁니다. */
export function inFlightSecOf(policy: EmergencyCallPolicy): number {
  return policy.visibilitySec + policy.timeoutSec;
}

/**
 * 접수를 다시 시도해도 되는 기록인지(`emergency_calls`와 `incidents`를 이은 행에서 봄).
 * - 사건이 닫히지 않음(`RESOLVED`·`DISMISSED`가 아님): 자동 119의 접수 실패(`CALL_RETRY`)와 도움 요청.
 * - 사건이 `RESOLVED`이고 닫은 뒤 허용된 접수: 그 사건에 담당자 `CALL_119` 조치가 있거나, 접수 기록이 사건을 닫은 시각(`closed_at`)보다 뒤에 만들어짐(#135 출동 확인 끝의 119).
 *   `report()`는 닫힌 사건에 `isClosedAllowed`가 있을 때만 기록을 만들므로(#291) 닫은 뒤에 만든 기록은 허용된 접수뿐입니다.
 * 자동 119가 실패한 뒤 현장 대응·오탐으로 닫힌 사건은 기록이 닫기 전에 만들어졌고 `CALL_119` 조치가 없어 대상이 아닙니다. `DISMISSED`는 늘 대상이 아닙니다.
 */
function retryableCall(): SQL {
  return or(
    notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES]),
    and(
      eq(incidents.status, "RESOLVED"),
      or(
        sql`exists (select 1 from ${incidentActions} where ${incidentActions.incidentId} = ${incidents.id} and ${incidentActions.actionType} = 'CALL_119')`,
        and(isNotNull(incidents.closedAt), gt(emergencyCalls.createdAt, incidents.closedAt)),
      ),
    ),
  ) as SQL;
}

/**
 * 접수되지 않은 접수 기록의 사건 ID(오래된 기록부터). `accepted_at`이 없고, `sent_at`이 없거나 DB 시각 기준 `inFlightSec` 넘게 지났으며,
 * 접수를 다시 시도해도 되는(`retryableCall()`: 닫히지 않은 사건, 또는 `RESOLVED` 사건의 닫은 뒤 허용된 접수) 기록입니다.
 * 호출 중인 기록(`sent_at`이 `inFlightSec` 안), 접수된 기록, 조치로 닫힌 사건의 자동 119 기록은 돌려주지 않습니다. 주기 점검(#107)이 이 사건마다 `retryAcceptance()`를 부릅니다.
 * 닫힌 사건(`RESOLVED`)의 담당자 119 신고는 `CALL_RETRY` 타이머를 걸지 않으므로(타이머 칸은 출동 확인과 나눠 쓰지 않음) 이 조회가 유일한 길입니다.
 * 부를 때 `claim()`이 다시 확인하므로 겹쳐 불러도 호출은 한 번입니다.
 */
export async function listUnacceptedEmergencyCalls(db: Pick<DbExecutor, "select">, policy: EmergencyCallPolicy, options: { limit?: number } = {}): Promise<string[]> {
  const rows = await db
    .select({ incidentId: emergencyCalls.incidentId })
    .from(emergencyCalls)
    .innerJoin(incidents, eq(incidents.id, emergencyCalls.incidentId))
    .where(
      and(
        isNull(emergencyCalls.acceptedAt),
        or(isNull(emergencyCalls.sentAt), lt(emergencyCalls.sentAt, sql`now() - make_interval(secs => ${inFlightSecOf(policy)})`)),
        retryableCall(),
      ),
    )
    .orderBy(asc(emergencyCalls.createdAt))
    .limit(options.limit ?? 100);
  return rows.map((row) => row.incidentId);
}

/**
 * 1단계(상한 확인) 자리(#105 `createCallCapGate`). 사건 행을 잠근 트랜잭션 안에서 부릅니다.
 * `proceed: false`면 접수 기록을 만들지 않고 끝납니다. 보류·미룸의 상태 변경과 알림(아웃박스)은 게이트가 같은 트랜잭션에 넣고,
 * 운영 알림처럼 커밋 뒤에 할 일은 `afterCommit`으로 돌려줍니다(이 함수가 커밋 뒤에 부름).
 */
export type EmergencyCallGate = (
  ctx: OutboxContext,
  input: { incident: IncidentRow; trigger: EmergencyCallTrigger; now: Date },
) => Promise<{ proceed: true } | { proceed: false; reason: string; afterCommit?: () => Promise<void> }>;

export interface EmergencyCallClock {
  /** 지난 시간을 재는 시계(밀리초). 시험에서 가짜 시계로 바꿉니다. */
  nowMs(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: EmergencyCallClock = {
  nowMs: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface EmergencyCallDeps {
  policy: EmergencyCallPolicy;
  transport: Mock119Transport;
  /** 주소 복호화(`purpose=address`)와 신고 내용 암호화(`purpose=emergency_call`) */
  cipher: Pick<FieldCipher, "encrypt" | "decrypt">;
  audit: AuditLog;
  /** 감사 로그 저장을 기다리는 시간(밀리초). `emergencyAuditPolicyFromConfig(config).timeoutMs` */
  auditTimeoutMs: number;
  /** 비상 기록이 남을 때 부릅니다(운영 알림). */
  onAuditFallback?: (info: AuditFallbackInfo) => void | Promise<void>;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /** `AD-061` 링크의 기본 주소(`ADMIN_WEB_BASE_URL`) */
  adminWebBaseUrl: string;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
  /** 1단계(상한 확인) 자리. #105의 `createCallCapGate` */
  gate?: EmergencyCallGate;
  clock?: EmergencyCallClock;
}

export interface EmergencyCallRequest {
  incidentId: string;
  trigger: EmergencyCallTrigger;
  /**
   * 닫힌 사건(`RESOLVED`)에 접수하는 것을 허용합니다. 기본은 허용하지 않음입니다(#291).
   * 사건을 스스로 `RESOLVED`로 닫은 뒤 부르는 쪽만 참으로 넘깁니다: 담당자의 119 신고(`CALL_119`, #108 `reportEmergency`)와
   * 출동 확인 끝의 119(#135, 명세 F-INC-11: 사건은 `RESOLVED` 그대로, 사유 `NO_RESPONSE`).
   * 허용이 없으면 닫힌 사건에는 사유와 상관없이 접수하지 않습니다. 자동 경로(무응답·발송 실패·상태를 볼 수 없음)가 사건을 확인한 뒤
   * `report()`를 부르기 전에 담당자가 조치로 끝낸 사건에 119가 나가지 않게 하려는 것입니다(#105 독립 검토 1번, #108 검토 important 1번).
   * 허용이 있어도 `DISMISSED`(오탐) 사건은 접수하지 않습니다(오탐 뒤 119는 #108이 먼저 `RESOLVED`로 바꾼 뒤 부름).
   */
  isClosedAllowed?: boolean;
  /**
   * 부르는 쪽이 확인한 다음 동작. 주면 사건 행을 잠근 뒤 다음 동작이 이 값이 아니면 접수하지 않습니다(`NOT_IN_STEP`).
   * 처리기가 커밋한 뒤 접수하기 전에 사건이 다른 다음 동작으로 바뀐 경우를 막습니다. 예: "상태를 볼 수 없음" 마감 뒤 좌표가 다시 들어와 풀림(#129).
   */
  expectedPhase?: EscalationPhase;
  /**
   * 참이면 사건 행을 잠근 뒤 다음 동작이 119 보류(`CALL_HOLD`)일 때 접수하지 않습니다(`NOT_IN_STEP`). 보류 5분과 재확인을 건너뛰지 않게 합니다.
   * DLQ 처리기의 2차 담당자 발송 실패가 씁니다(명세 F-ESC-04 표, 부록 B 300번). 처리기가 사건을 확인한 뒤 접수하기 전에
   * 다른 발송 실패가 먼저 사건을 보류에 넣은 경우도 막습니다.
   */
  isRejectedInCallHold?: boolean;
  /**
   * 이번 호출이 사건을 바꿀 때(접수 기록을 남김, 또는 1단계가 119 보류·미룸으로 돌림) 그 변경과 같은 트랜잭션 안에서 부릅니다.
   * DLQ 처리기가 처리 결과(`dlq_result`)와 중복 방지 키를 사건을 실제로 바꾼 쪽에만 남기려고 씁니다(#522). 던지면 사건 변경도 되돌아갑니다.
   */
  onChanged?: (tx: DbExecutor) => Promise<void>;
}

export type EmergencyCallNoChange =
  | "NOT_FOUND"
  /** 2단계의 조건(`NOTIFYING_2ND`)이 아님: 이미 119로 넘어갔거나 다른 처리가 끝냈습니다. */
  | "NOT_IN_STEP"
  /**
   * 닫힌 사건(`RESOLVED`·`DISMISSED`)이고 부르는 쪽이 닫힌 사건 접수를 허용하지 않음(#291). `DISMISSED`는 허용이 있어도 이 값입니다.
   * `retryAcceptance()`에서는 재시도해도 되는 기록이 아님(조치로 닫힌 사건의 자동 119, #292)도 이 값입니다.
   */
  | "CLOSED"
  | "ALREADY_REPORTED"
  | "ALREADY_ACCEPTED"
  /** 1단계(상한 확인)가 보류함 */
  | "HELD"
  /** 다른 곳이 지금 호출 중 */
  | "IN_FLIGHT"
  | "NO_RECORD";

export type EmergencyCallResult =
  | { kind: "ACCEPTED"; incidentId: string; acceptNo: string | null; attempts: number }
  | { kind: "FAILED"; incidentId: string; reason: string; attempts: number }
  | { kind: "NO_CHANGE"; reason: EmergencyCallNoChange };

export interface EmergencyCall {
  /** 2~5단계. 접수 기록이 이미 있거나 상태 조건이 맞지 않으면 아무것도 하지 않습니다. */
  report(outbox: Outbox, request: EmergencyCallRequest): Promise<EmergencyCallResult>;
  /**
   * 접수만 다시 시도합니다. 주기 점검(#107)과, 같은 요청 ID로 다시 온 담당자 119 신고(#292)가 부릅니다. 상태는 바꾸지 않고, 접수 기록이 있고 아직 접수되지 않았을 때만 보냅니다.
   * 이미 접수됐거나(`ALREADY_ACCEPTED`) 다른 곳이 호출 중이면(`IN_FLIGHT`) 아무것도 하지 않아 겹쳐 불러도 호출은 한 번입니다. 성공하면 그때 "119 신고됨(모의)"을 보냅니다.
   * 조치로 닫힌 사건의 자동 119처럼 재시도해도 되는 기록이 아니면(`listUnacceptedEmergencyCalls()`와 같은 조건) `CLOSED`로 끝납니다.
   */
  retryAcceptance(outbox: Outbox, request: { incidentId: string }): Promise<EmergencyCallResult>;
  /**
   * 119로 넘어간 뒤 회복된 사건을 모의 119에 알립니다(F-ESC-07 6번, #109). 같은 사건 번호로 "정상 회복" 메시지를 한 번 보내고
   * 접수 기록의 `recovery_notified_at`에 시각을 남깁니다. 접수 기록이 없거나, 사건에 회복 시각이 없거나, 이미 알렸으면 보내지 않습니다.
   * 5xx·제한시간 초과는 접수와 같은 간격으로 다시 보내고, 끝내 실패하면 운영 알림(`MOCK_119_CALL_FAILED`, 사유 `RECOVERY_NOTICE_FAILED`)을 한 번 보냅니다.
   */
  notifyRecovered(outbox: Outbox, request: { incidentId: string }): Promise<RecoveryNoticeResult>;
}

export type RecoveryNoticeResult =
  | { kind: "SENT"; attempts: number }
  | { kind: "FAILED"; reason: string; attempts: number }
  | { kind: "SKIPPED"; reason: "NO_RECORD" | "NOT_RECOVERED" | "ALREADY_NOTIFIED" };

/** 상태 전이를 이 함수가 하지 않는 접수 사유: 도움 요청은 만들 때 이미 `ESCALATED_119`이고, 담당자의 `CALL_119`는 부르는 쪽이 사건을 끝냅니다. */
const NO_TRANSITION: readonly EmergencyCallTrigger[] = ["HELP_REQUEST", "MANUAL"];

/** 신고 내용 암호화가 실패했을 때 `emergency_calls.payload_missing_reason`과 운영 알림에 남기는 사유 코드 */
const PAYLOAD_MISSING_REASON = "ENCRYPT_FAILED";

const SITUATION_LABEL = {
  NO_RESPONSE: "무응답",
  PUSH_FAILED: "알림 발송 실패",
  MANUAL: "담당자 요청",
  HELP_REQUEST: "도움 요청 버튼",
  UNOBSERVED: "상태를 볼 수 없음",
} as const satisfies Record<EmergencyCallTrigger, string>;

const TYPE_LABEL = { FALL: "낙상 의심", HELP_REQUEST: "도움 요청", LYING_LONG: "장시간 누움" } as const satisfies Record<IncidentRow["type"], string>;

const CLOSED: IncidentStatus[] = [...CLOSED_INCIDENT_STATUSES];

function ageAt(birthDate: string, at: Date): number {
  const birth = new Date(`${birthDate}T00:00:00Z`);
  let age = at.getUTCFullYear() - birth.getUTCFullYear();
  if (at.getUTCMonth() < birth.getUTCMonth() || (at.getUTCMonth() === birth.getUTCMonth() && at.getUTCDate() < birth.getUTCDate())) {
    age -= 1;
  }
  return age;
}

/** 로그·사건 이력·운영 알림에 쓸 수 있는 코드 모양(대문자·숫자·밑줄). 모르는 모양이면 일반 코드로 바꿉니다. */
function safeReason(reason: string): string {
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(reason) ? reason : "CALL_FAILED";
}

export function createEmergencyCall(deps: EmergencyCallDeps): EmergencyCall {
  const { policy, transport, logger } = deps;
  const clock = deps.clock ?? realClock;
  if (!Number.isInteger(policy.attempts) || policy.attempts < 1 || policy.delaysSec.length !== policy.attempts - 1) {
    throw new Error("policy: 간격 수는 시도 횟수보다 하나 적어야 합니다");
  }
  // 같은 메시지를 다른 긴급 워커가 다시 집지 않도록 모든 시도가 긴급 큐 가시성보다 짧아야 합니다(F-ESC-07 4번).
  if (!(worstCaseCallSec(policy) < policy.visibilitySec)) {
    throw new Error("모의 119 호출의 최대 소요 시간이 긴급 큐 가시성보다 짧아야 합니다");
  }
  const inFlightSec = inFlightSecOf(policy);

  // ---- 3단계 (가): 접수 기록 ----

  async function buildPayload(ctx: OutboxContext, incident: IncidentRow, trigger: EmergencyCallTrigger): Promise<string | null> {
    const [recipient] = await ctx.tx.select().from(recipients).where(eq(recipients.id, incident.recipientId)).limit(1);
    if (!recipient) {
      throw new Error("대상자를 찾을 수 없습니다");
    }
    // 주소 복호화는 이 함수 안에서만 합니다. 감사 로그 저장이 실패해도 신고를 멈추지 않고 비상 기록을 남깁니다(F-OPS-05).
    // 복호화 자체가 실패하면 신고를 멈추지 않고 주소 없이 보냅니다(사람 목숨이 걸린 신고라 주소 문제로 막지 않음). 로그에는 실패한 사실만 남깁니다.
    let addressDetail: string | null = null;
    try {
      addressDetail = await withEmergencyAudit({
        audit: deps.audit,
        logger,
        entry: { action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", actor: { type: "SYSTEM" }, targetId: incident.id, traceId: incident.traceId, detail: { trigger } },
        timeoutMs: deps.auditTimeoutMs,
        authorize: () => undefined,
        run: () => deps.cipher.decrypt("address", recipient.addressDetailEnc),
        ...(deps.onAuditFallback ? { onFallback: deps.onAuditFallback } : {}),
      });
    } catch {
      logger.error("신고 내용의 주소를 복호화하지 못해 주소 없이 신고함", { traceId: incident.traceId, incidentId: incident.id });
    }
    // 신고 내용: 이름, 주소(상세 포함), 나이·성별, 감지 시각, 상황. 건강정보와 실시간 링크는 넣지 않습니다(F-ESC-03).
    // 상황에는 신고 경로와 실제로 기록된 재확인 결과만 적습니다(재확인을 거치지 않은 경로에 "위험 지속"을 적지 않음).
    const situation = [TYPE_LABEL[incident.type], SITUATION_LABEL[trigger], ...(incident.recheckResult === "DANGER_PERSISTS" ? ["재확인 위험 지속"] : [])].join(", ");
    const payload = {
      name: recipient.name,
      address: { region: recipient.addressRegion, detail: addressDetail },
      age: ageAt(recipient.birthDate, incident.detectedAt),
      gender: recipient.gender,
      detectedAt: incident.detectedAt.toISOString(),
      situation,
    };
    // 암호화가 실패해도(KMS 장애 등) 119 접수를 막지 않고 신고 내용 없이 진행합니다. 평문으로 저장하지 않습니다(F-ESC-07 2번, #306).
    try {
      return await deps.cipher.encrypt("emergency_call", JSON.stringify(payload));
    } catch {
      logger.error("신고 내용을 암호화하지 못해 신고 내용 없이 접수함", { traceId: incident.traceId, incidentId: incident.id, reason: PAYLOAD_MISSING_REASON });
      return null;
    }
  }

  type Prepared =
    | { kind: "PREPARED"; isPayloadMissing: boolean; change: { status: IncidentStatus; step: Step | null; recipientId: string; traceId: string; updatedAt: Date; incidentId: string } }
    | { kind: "NO_CHANGE"; reason: EmergencyCallNoChange; afterCommit?: () => Promise<void> };

  async function prepare(ctx: OutboxContext, request: EmergencyCallRequest): Promise<Prepared> {
    const { tx } = ctx;
    const [incident] = await tx.select().from(incidents).where(eq(incidents.id, request.incidentId)).for("update");
    if (!incident) {
      return { kind: "NO_CHANGE", reason: "NOT_FOUND" };
    }
    // 닫힌 사건은 부르는 쪽이 허용했을 때(`RESOLVED`만)만 접수합니다. 접수 기록 확인과 1단계보다 먼저 봅니다(#291).
    // 자동 경로가 사건을 확인한 뒤 잠그기 전에 담당자가 조치로 끝냈을 수 있습니다. 그 사건에 무응답 119가 나가면 안 됩니다.
    if (CLOSED.includes(incident.status) && (incident.status !== "RESOLVED" || request.isClosedAllowed !== true)) {
      logger.info("닫힌 사건이라 119를 접수하지 않음", { traceId: incident.traceId, incidentId: incident.id, trigger: request.trigger, status: incident.status });
      return { kind: "NO_CHANGE", reason: "CLOSED" };
    }
    if (request.expectedPhase !== undefined && incident.timerPhase !== request.expectedPhase) {
      logger.info("다음 동작이 바뀌어 119를 접수하지 않음", { traceId: incident.traceId, incidentId: incident.id, trigger: request.trigger, timerPhase: incident.timerPhase });
      return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
    }
    if (request.isRejectedInCallHold === true && incident.timerPhase === "CALL_HOLD") {
      logger.info("119 보류 중이라 119를 접수하지 않음", { traceId: incident.traceId, incidentId: incident.id, trigger: request.trigger });
      return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
    }
    const now = await dbNow(tx);
    const [existing] = await tx.select({ id: emergencyCalls.id }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incident.id)).limit(1);
    if (existing) {
      return { kind: "NO_CHANGE", reason: "ALREADY_REPORTED" };
    }
    // 1단계(상한 확인, #105): 하루 상한·점수 불일치면 119 보류, 시스템 전체 상한이면 미룸. 게이트가 같은 트랜잭션에 상태와 알림을 남깁니다.
    const gate = (await deps.gate?.(ctx, { incident, trigger: request.trigger, now })) ?? { proceed: true as const };
    if (!gate.proceed) {
      // 게이트는 사건을 바꿨을 때만 `proceed: false`를 돌려줍니다(바뀐 행이 없으면 접수로 넘어감).
      await request.onChanged?.(tx);
      logger.info("119 접수를 보류함", { traceId: incident.traceId, incidentId: incident.id, reason: gate.reason });
      return { kind: "NO_CHANGE", reason: "HELD", ...(gate.afterCommit ? { afterCommit: gate.afterCommit } : {}) };
    }
    // 접수 호출이 끝나기 전에 프로그램이 멈추면 이 마감 이후 주기 점검이 접수만 다시 시도합니다(가시성만큼 기다려 진행 중인 호출과 겹치지 않게 함).
    const retryDueAt = new Date(now.getTime() + policy.visibilitySec * 1000);
    let status = incident.status;
    // 2단계: 조건부 업데이트. 바뀐 행이 없으면 끝납니다.
    if (!NO_TRANSITION.includes(request.trigger) && incident.status !== "RESOLVED") {
      const changed = await tx
        .update(incidents)
        .set({ status: "ESCALATED_119", escalatedAt: now, timerPhase: "CALL_RETRY", timerDueAt: retryDueAt })
        .where(and(eq(incidents.id, incident.id), eq(incidents.status, "NOTIFYING_2ND")))
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
      }
      status = "ESCALATED_119";
    } else if (incident.status === "ESCALATED_119") {
      await tx.update(incidents).set({ timerPhase: "CALL_RETRY", timerDueAt: retryDueAt }).where(and(eq(incidents.id, incident.id), eq(incidents.status, "ESCALATED_119")));
    }
    // 3단계: 접수 기록(사건당 1건)과 신고 내용(암호화).
    const payloadEnc = await buildPayload(ctx, incident, request.trigger);
    await tx.insert(emergencyCalls).values({
      incidentId: incident.id,
      trigger: request.trigger,
      payloadEnc,
      payloadMissingReason: payloadEnc === null ? PAYLOAD_MISSING_REASON : null,
    });
    await recordIncidentEvent(tx, { incidentId: incident.id, kind: "ESCALATED_119", detail: { trigger: request.trigger }, occurredAt: now });
    await request.onChanged?.(tx);
    return {
      kind: "PREPARED",
      isPayloadMissing: payloadEnc === null,
      change: { incidentId: incident.id, recipientId: incident.recipientId, status, step: (incident.currentStep as Step | null) ?? null, updatedAt: now, traceId: incident.traceId },
    };
  }


  // ---- 3단계 (나): 호출 ----

  interface Claimed {
    incidentId: string;
    callId: string;
    trigger: EmergencyCallTrigger;
    /** 이번 호출의 첫 메시지에 적는 재전송 횟수 */
    firstResend: number;
    displayNo: string;
    detectedAt: Date;
    traceId: string;
    /** 관리자 모의 낙상 사건이면 메시지 첫머리에 `[모의 낙상]`을 붙입니다(06장 8-7, #415). */
    isMockFall: boolean;
  }

  /**
   * 접수 기록을 잠그고 호출할 권리를 잡습니다. 접수됐거나 다른 곳이 호출 중이면 잡지 못합니다.
   * `isRetry`(`retryAcceptance()`)면 재시도해도 되는 기록(`retryableCall()`)일 때만 잡습니다. 아니면 `CLOSED`입니다.
   * `report()`의 첫 호출은 `prepare()`가 같은 판단(닫힌 사건은 `isClosedAllowed`일 때만)을 이미 했으므로 다시 보지 않습니다.
   */
  async function claim(ctx: OutboxContext, incidentId: string, isRetry: boolean): Promise<Claimed | { kind: "NO_CHANGE"; reason: EmergencyCallNoChange }> {
    const { tx } = ctx;
    const [incident] = await tx.select().from(incidents).where(eq(incidents.id, incidentId)).for("update");
    if (!incident) {
      return { kind: "NO_CHANGE", reason: "NOT_FOUND" };
    }
    const [call] = await tx.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId)).for("update");
    if (!call) {
      return { kind: "NO_CHANGE", reason: "NO_RECORD" };
    }
    if (call.acceptedAt !== null) {
      return { kind: "NO_CHANGE", reason: "ALREADY_ACCEPTED" };
    }
    if (isRetry) {
      const [retryable] = await tx
        .select({ id: emergencyCalls.id })
        .from(emergencyCalls)
        .innerJoin(incidents, eq(incidents.id, emergencyCalls.incidentId))
        .where(and(eq(emergencyCalls.id, call.id), retryableCall()));
      if (!retryable) {
        logger.info("조치로 닫힌 사건이라 119 접수를 다시 시도하지 않음", { traceId: incident.traceId, incidentId, trigger: call.trigger, status: incident.status });
        return { kind: "NO_CHANGE", reason: "CLOSED" };
      }
    }
    const now = await dbNow(tx);
    if (call.sentAt !== null && now.getTime() - call.sentAt.getTime() < inFlightSec * 1000) {
      return { kind: "NO_CHANGE", reason: "IN_FLIGHT" };
    }
    const firstResend = call.sentAt === null ? 0 : call.retryCount + 1;
    // 이번 호출이 쓸 수 있는 번호(처음부터 마지막 시도까지)를 호출 전에 저장합니다. 호출 도중 멈춰 `finalize`를 못 거쳐도
    // 다음 `claim`이 이미 올라간 메시지와 같은 번호를 쓰지 않습니다. 호출 전에 멈추면 번호가 건너뛸 수 있는데,
    // 같은 신고임은 사건 번호로 알아보므로 겹치는 것보다 낫습니다(F-ESC-03 5번, #305).
    await tx
      .update(emergencyCalls)
      .set({ sentAt: now, retryCount: firstResend + policy.attempts - 1 })
      .where(eq(emergencyCalls.id, call.id));
    return {
      incidentId,
      callId: call.id,
      trigger: call.trigger,
      firstResend,
      displayNo: incident.displayNo,
      detectedAt: incident.detectedAt,
      traceId: incident.traceId,
      isMockFall: incident.mockFallScenario !== null,
    };
  }

  interface CallOutcome {
    accepted: boolean;
    acceptNo: string | null;
    attempts: number;
    reason: string;
    /** 429가 알려 준 대기 시간(초). 다음 동작의 마감에 반영합니다. */
    retryAfterSec: number | null;
  }

  /**
   * Discord 119 채널에 보냅니다(할 일 3). 5xx·제한시간 초과는 2초·5초 뒤 다시 보내 3번까지, 401·403·404는 바로 실패입니다.
   * 429는 `retry_after`가 이번 수신의 남은 가시성(30초 − 지난 시간) 안이면 그만큼 기다렸다 다시 보내고, 넘으면 기다리지 않고 이번 시도를 실패로 봅니다(부록 B 94번).
   */
  async function callMock119(claimed: Claimed, startedMs: number): Promise<CallOutcome> {
    const adminLink = adminCallLink(deps.adminWebBaseUrl, claimed.incidentId);
    let attempts = 0;
    for (;;) {
      // 메시지에는 사건 번호와 재전송 횟수를 넣어, 응답을 못 받았는데 올라간 메시지도 같은 신고임을 알 수 있게 합니다(중복 방지).
      const content = renderMock119Message(
        {
          kind: "ACCEPT",
          displayNo: claimed.displayNo,
          trigger: claimed.trigger,
          detectedAt: claimed.detectedAt,
          retryCount: claimed.firstResend + attempts,
          adminLink,
        },
        { isMockFall: claimed.isMockFall },
      );
      let result: Mock119SendResult;
      try {
        result = await transport.send(content);
      } catch {
        result = { ok: false, kind: "RETRYABLE", reason: "TRANSPORT_ERROR" };
      }
      attempts += 1;
      if (result.ok) {
        return { accepted: true, acceptNo: result.messageId, attempts, reason: "ACCEPTED", retryAfterSec: null };
      }
      const reason = safeReason(result.reason);
      const retryAfterSec = result.kind === "RATE_LIMITED" ? result.retryAfterSec : null;
      if (result.kind === "FATAL" || attempts >= policy.attempts) {
        return { accepted: false, acceptNo: null, attempts, reason, retryAfterSec };
      }
      if (result.kind === "RATE_LIMITED") {
        const waitMs = Math.ceil(result.retryAfterSec * 1000);
        const remainingMs = policy.visibilitySec * 1000 - (clock.nowMs() - startedMs);
        if (waitMs > remainingMs) {
          // 기다리지 않고 3번 모두 실패한 것과 같은 길로 보냅니다. 가시성을 늘려 기다리지 않습니다.
          return { accepted: false, acceptNo: null, attempts, reason: "RATE_LIMIT_EXCEEDS_WINDOW", retryAfterSec };
        }
        await clock.sleep(waitMs);
      } else {
        await clock.sleep((policy.delaysSec[attempts - 1] ?? 0) * 1000);
      }
    }
  }

  // ---- 4단계: 알림 ----

  async function audienceOf(ctx: OutboxContext, recipientId: string): Promise<{ name: string; assignees: string[]; guardians: string[] }> {
    const { tx } = ctx;
    const [recipient] = await tx.select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled }).from(recipients).where(eq(recipients.id, recipientId)).limit(1);
    if (!recipient) {
      throw new Error("대상자를 찾을 수 없습니다");
    }
    const assignees = await tx
      .select({ userId: recipientAssignments.userId })
      .from(recipientAssignments)
      .where(and(eq(recipientAssignments.recipientId, recipientId), inArray(recipientAssignments.alertPriority, [1, 2])));
    // 공유 알림이 꺼진 대상자의 사건에는 보호자 알림을 만들지 않습니다.
    const linked = recipient.isGuardianAlertEnabled
      ? await tx.select({ userId: guardians.userId }).from(guardians).where(and(eq(guardians.recipientId, recipientId), isNull(guardians.unlinkedAt)))
      : [];
    return { name: recipient.name, assignees: [...new Set(assignees.map((a) => a.userId))], guardians: [...new Set(linked.map((g) => g.userId))] };
  }

  /** 같은 사건에서 같은 종류의 알림이 이미 있으면 만들지 않습니다(접수 재시도·동시 호출에도 한 사람에게 한 번). */
  async function notifyOnce(
    ctx: OutboxContext,
    input: {
      incidentId: string;
      traceId: string;
      userId: string;
      template: "ESCALATED_119" | "CALL_FAILED";
      target: "ASSIGNEE" | "GUARDIAN";
      recipientName: string;
      callTrigger: EmergencyCallTrigger;
    },
  ): Promise<void> {
    const type = INCIDENT_NOTIFICATION_TYPES[input.template];
    const [already] = await ctx.tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.incidentId, input.incidentId), eq(notifications.userId, input.userId), eq(notifications.type, type)))
      .limit(1);
    if (already) {
      return;
    }
    await requestIncidentNotification(ctx, {
      incidentId: input.incidentId,
      userId: input.userId,
      type,
      step: null,
      target: input.target,
      ...renderIncidentNotification(input.template, { recipientName: input.recipientName, callTrigger: input.callTrigger }),
      traceId: input.traceId,
    });
  }

  interface Finalized {
    kind: "ACCEPTED" | "FAILED";
    change: { incidentId: string; recipientId: string; status: IncidentStatus; step: Step | null; updatedAt: Date; traceId: string };
    step: Step | null;
  }

  /** 결과를 기록하고 알림을 만듭니다. "119 신고됨(모의)"은 접수 결과를 받은 이 트랜잭션에서만 만듭니다(하지 말 것). */
  async function finalize(ctx: OutboxContext, claimed: Claimed, outcome: CallOutcome): Promise<Finalized | { kind: "NO_CHANGE"; reason: EmergencyCallNoChange }> {
    const { tx } = ctx;
    const [incident] = await tx.select().from(incidents).where(eq(incidents.id, claimed.incidentId)).for("update");
    if (!incident) {
      return { kind: "NO_CHANGE", reason: "NOT_FOUND" };
    }
    const now = await dbNow(tx);
    const updated = await tx
      .update(emergencyCalls)
      .set({
        sentAt: now,
        // `claim`이 저장해 둔 번호 중 실제로 쓴 마지막 번호로 맞춥니다(올리지 않고 같거나 줄어듦).
        retryCount: claimed.firstResend + outcome.attempts - 1,
        result: outcome.accepted ? "ACCEPTED" : `FAILED:${outcome.reason}`,
        ...(outcome.accepted ? { acceptedAt: now, acceptNo: outcome.acceptNo } : {}),
      })
      .where(and(eq(emergencyCalls.id, claimed.callId), isNull(emergencyCalls.acceptedAt)))
      .returning({ id: emergencyCalls.id });
    if (updated.length === 0) {
      return { kind: "NO_CHANGE", reason: "ALREADY_ACCEPTED" };
    }
    const audience = await audienceOf(ctx, incident.recipientId);
    // "119 신고됨(모의)" 본문을 접수 사유별로 고르려고 사유를 넘깁니다(#1095). 알림 종류와 "사람마다 한 번"은 그대로입니다.
    const base = { incidentId: incident.id, traceId: incident.traceId, recipientName: audience.name, callTrigger: claimed.trigger };
    if (outcome.accepted) {
      await recordIncidentEvent(tx, {
        incidentId: incident.id,
        kind: "CALL_ACCEPTED",
        detail: { trigger: claimed.trigger, attempts: outcome.attempts, resendCount: claimed.firstResend + outcome.attempts - 1 },
        occurredAt: now,
      });
      await tx.update(incidents).set({ timerPhase: null, timerDueAt: null }).where(and(eq(incidents.id, incident.id), eq(incidents.timerPhase, "CALL_RETRY")));
      for (const userId of audience.assignees) {
        await notifyOnce(ctx, { ...base, userId, template: "ESCALATED_119", target: "ASSIGNEE" });
      }
      if (claimed.trigger === "NO_RESPONSE") {
        // 무응답 경로의 보호자에게는 "119 신고됨" 대신 "담당자 무응답" 1건만 보냅니다(G-61).
        await requestNoResponseNotifications(ctx, { incidentId: incident.id });
      } else {
        for (const userId of audience.guardians) {
          await notifyOnce(ctx, { ...base, userId, template: "ESCALATED_119", target: "GUARDIAN" });
        }
      }
    } else {
      await recordIncidentEvent(tx, { incidentId: incident.id, kind: "CALL_FAILED", detail: { trigger: claimed.trigger, reason: outcome.reason, attempts: outcome.attempts }, occurredAt: now });
      // 상태는 `ESCALATED_119` 그대로 두고 다음 동작을 `CALL_RETRY`로 둬 주기 점검(#107)이 접수만 다시 시도하게 합니다.
      // 429가 알려 준 대기 시간이 있으면 그만큼 뒤를 마감으로 둡니다. DLQ로 보내지 않습니다.
      const dueAt = new Date(now.getTime() + Math.ceil((outcome.retryAfterSec ?? 0) * 1000));
      await tx
        .update(incidents)
        .set({ timerPhase: "CALL_RETRY", timerDueAt: dueAt })
        .where(and(eq(incidents.id, incident.id), notInArray(incidents.status, CLOSED)));
      // 접수가 안 된 사실을 알아야 담당자와 보호자가 직접 119에 걸 수 있습니다.
      for (const userId of audience.assignees) {
        await notifyOnce(ctx, { ...base, userId, template: "CALL_FAILED", target: "ASSIGNEE" });
      }
      for (const userId of audience.guardians) {
        await notifyOnce(ctx, { ...base, userId, template: "CALL_FAILED", target: "GUARDIAN" });
      }
    }
    const step = (incident.currentStep as Step | null) ?? null;
    return {
      kind: outcome.accepted ? "ACCEPTED" : "FAILED",
      step,
      change: { incidentId: incident.id, recipientId: incident.recipientId, status: incident.status, step, updatedAt: now, traceId: incident.traceId },
    };
  }

  async function publishChange(change: Finalized["change"]): Promise<void> {
    await deps.notifyIncidentUpdated?.({ ...change, isNew: false });
  }

  async function deliver(outbox: Outbox, incidentId: string, startedMs: number, isRetry: boolean): Promise<EmergencyCallResult> {
    const claimed = await outbox.transaction((ctx) => claim(ctx, incidentId, isRetry));
    if ("kind" in claimed) {
      return claimed;
    }
    const outcome = await callMock119(claimed, startedMs);
    const finalized = await outbox.transaction((ctx) => finalize(ctx, claimed, outcome));
    if (finalized.kind === "NO_CHANGE") {
      return finalized;
    }
    // 5단계: 로그. 사건 ID·추적 ID·사유 코드·횟수만 남깁니다(웹훅 주소·이름·주소는 없음).
    const fields = {
      traceId: claimed.traceId,
      incidentId,
      trigger: claimed.trigger,
      attempts: outcome.attempts,
      resendCount: claimed.firstResend + outcome.attempts - 1,
      elapsedMs: Math.round(clock.nowMs() - startedMs),
    };
    await publishChange(finalized.change);
    if (outcome.accepted) {
      logger.info("모의 119 접수됨", fields);
      return { kind: "ACCEPTED", incidentId, acceptNo: outcome.acceptNo, attempts: outcome.attempts };
    }
    logger.error("모의 119 접수 실패", { ...fields, failure: outcome.reason });
    // 운영 알림은 한 번만 갑니다(같은 사건·종류는 중복 방지 키로 막음). 못 보내도 체인은 이어집니다.
    try {
      await deps.sendOpsAlert({
        kind: "MOCK_119_CALL_FAILED",
        subjectId: incidentId,
        messageType: null,
        stage: finalized.step,
        reason: outcome.reason,
        traceId: claimed.traceId,
      });
    } catch {
      logger.warn("모의 119 접수 실패 운영 알림을 보내지 못함", { traceId: claimed.traceId, incidentId });
    }
    return { kind: "FAILED", incidentId, reason: outcome.reason, attempts: outcome.attempts };
  }

  return {
    async report(outbox, request) {
      const startedMs = clock.nowMs();
      const prepared = await outbox.transaction((ctx) => prepare(ctx, request));
      if (prepared.kind === "NO_CHANGE") {
        if (prepared.afterCommit) {
          // 보류·미룸은 이미 커밋됐습니다. 운영 알림 등이 실패해도 결과는 그대로입니다.
          try {
            await prepared.afterCommit();
          } catch (error) {
            logger.error("119 보류 뒤 후속 작업 실패", { incidentId: request.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
          }
        }
        return { kind: "NO_CHANGE", reason: prepared.reason };
      }
      await publishChange(prepared.change);
      const result = await deliver(outbox, request.incidentId, startedMs, false);
      if (prepared.isPayloadMissing) {
        // 운영 알림은 사건마다 한 번(중복 방지 키)이고 사건 번호와 사유 코드만 담습니다. 119 호출이 끝난 뒤에 보내 호출을 늦추지 않고, 못 보내도 접수 결과는 그대로입니다.
        try {
          await deps.sendOpsAlert({
            kind: "EMERGENCY_CALL_PAYLOAD_MISSING",
            subjectId: request.incidentId,
            messageType: null,
            stage: prepared.change.step,
            reason: PAYLOAD_MISSING_REASON,
            traceId: prepared.change.traceId,
          });
        } catch {
          logger.warn("신고 내용 없이 접수한 운영 알림을 보내지 못함", { traceId: prepared.change.traceId, incidentId: request.incidentId });
        }
      }
      return result;
    },
    retryAcceptance(outbox, request) {
      return deliver(outbox, request.incidentId, clock.nowMs(), true);
    },
    async notifyRecovered(outbox, request) {
      const found = await outbox.transaction(async ({ tx }) => {
        const [row] = await tx
          .select({
            displayNo: incidents.displayNo,
            recoveredAt: incidents.recoveredAt,
            traceId: incidents.traceId,
            mockFallScenario: incidents.mockFallScenario,
            recoveryNotifiedAt: emergencyCalls.recoveryNotifiedAt,
          })
          .from(emergencyCalls)
          .innerJoin(incidents, eq(incidents.id, emergencyCalls.incidentId))
          .where(eq(emergencyCalls.incidentId, request.incidentId));
        return row ?? null;
      });
      if (!found) {
        return { kind: "SKIPPED", reason: "NO_RECORD" };
      }
      if (found.recoveredAt === null) {
        return { kind: "SKIPPED", reason: "NOT_RECOVERED" };
      }
      if (found.recoveryNotifiedAt !== null) {
        return { kind: "SKIPPED", reason: "ALREADY_NOTIFIED" };
      }
      const fields = { traceId: found.traceId, incidentId: request.incidentId };
      const content = renderMock119Message(
        { kind: "RECOVERED", displayNo: found.displayNo, recoveredAt: found.recoveredAt, adminLink: adminCallLink(deps.adminWebBaseUrl, request.incidentId) },
        { isMockFall: found.mockFallScenario !== null },
      );
      let attempts = 0;
      let reason: string;
      for (;;) {
        let result: Mock119SendResult;
        try {
          result = await transport.send(content);
        } catch {
          result = { ok: false, kind: "RETRYABLE", reason: "TRANSPORT_ERROR" };
        }
        attempts += 1;
        if (result.ok) {
          // 회복 시각을 넣은 곳(`applyRecovery`)이 한 번만 부르지만, 겹쳐 불러도 시각은 처음 것만 남깁니다.
          await outbox.transaction(({ tx }) =>
            tx
              .update(emergencyCalls)
              .set({ recoveryNotifiedAt: sql`now()` })
              .where(and(eq(emergencyCalls.incidentId, request.incidentId), isNull(emergencyCalls.recoveryNotifiedAt))),
          );
          logger.info("모의 119에 정상 회복을 알림", { ...fields, attempts });
          return { kind: "SENT", attempts };
        }
        reason = safeReason(result.reason);
        // 정상 회복 알림은 큐 메시지 처리 안에서 부르지 않으므로 429도 접수와 같은 간격으로 다시 보냅니다(가시성 계산 없음).
        if (result.kind === "FATAL" || attempts >= policy.attempts) {
          break;
        }
        await clock.sleep((policy.delaysSec[attempts - 1] ?? 0) * 1000);
      }
      logger.error("모의 119에 정상 회복을 알리지 못함", { ...fields, attempts, failure: reason });
      try {
        await deps.sendOpsAlert({
          kind: "MOCK_119_CALL_FAILED",
          subjectId: request.incidentId,
          messageType: null,
          stage: null,
          reason: "RECOVERY_NOTICE_FAILED",
          discriminator: "RECOVERED",
          traceId: found.traceId,
        });
      } catch {
        logger.warn("정상 회복 알림 실패 운영 알림을 보내지 못함", fields);
      }
      return { kind: "FAILED", reason, attempts };
    },
  };
}
