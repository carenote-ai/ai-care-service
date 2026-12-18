import { randomUUID } from "node:crypto";
import { HELP_CALL_WATCH_SEC, HELP_CANCEL_AFTER_SEC, HELP_POLL_SEC } from "./defaults.js";
import { SimulatorError } from "./errors.js";
import type { PhoneApiClient } from "./phone-api.js";
import type { Clock } from "./scenarios.js";

// 도움 요청 각본: 대상자 폰이 `POST /help-requests`로 요청을 보냅니다(명세 03 F-DET-05, 02 F-OPS-08 표, 이슈 #170).
// 감지 기기 이벤트가 아니라 대상자 폰 토큰으로 보내므로 낙상 각본(`scenarios.ts`)과 따로 둡니다.
//   call    요청 뒤 취소하지 않고 둡니다. 서버가 취소 유예(`help.cancel_grace_sec`, 5초)가 지나면 119(모의)로 보내는지, 접수 결과가 나오는지 봅니다.
//   cancel  요청 뒤 유예 안(`HELP_CANCEL_AFTER_SEC`)에 취소합니다. 119 없이 사건이 오탐(본인 확인)으로 끝나는지 봅니다.

export type HelpScenarioName = "call" | "cancel";

export interface HelpScenario {
  name: HelpScenarioName;
  title: string;
}

export const HELP_SCENARIOS: Record<HelpScenarioName, HelpScenario> = {
  call: { name: "call", title: "요청 뒤 5초에 119: 취소하지 않으면 취소 유예가 지난 뒤 서버가 119(모의)로 넘김" },
  cancel: { name: "cancel", title: "5초 안에 취소: 요청 뒤 곧바로 취소해 119 없이 사건이 오탐(본인 확인)으로 끝남" },
};

export function isHelpScenarioName(value: string): value is HelpScenarioName {
  return Object.hasOwn(HELP_SCENARIOS, value);
}

export class HelpScenarioError extends SimulatorError {}

export interface HelpRunDeps {
  api: PhoneApiClient;
  clock: Clock;
  log: (line: string) => void;
  signal?: AbortSignal | undefined;
}

export interface HelpRunOptions {
  scenario: HelpScenario;
  /** 같은 값으로 다시 보내면 서버가 처음 결과를 돌려줍니다. 시험이 고정합니다. */
  clientRequestId?: string;
}

export type HelpOutcome = "CALL_ACCEPTED" | "CALL_FAILED" | "CALL_PENDING" | "CANCELLED" | "MERGED" | "REJECTED" | "ABORTED";

export interface HelpRunResult {
  incidentId: string | null;
  outcome: HelpOutcome;
}

const failure = (what: string, status: number, code: string | null) => `${what}: HTTP ${status}${code ? ` ${code}` : ""}`;

export async function runHelpRequestScenario(deps: HelpRunDeps, options: HelpRunOptions): Promise<HelpRunResult> {
  const { api, clock, log } = deps;
  const aborted = () => deps.signal?.aborted === true;
  const sent = await api.postHelpRequest(options.clientRequestId ?? randomUUID());
  if (!sent.isOk || sent.incidentId === null) {
    log(`도움 요청이 받아들여지지 않았습니다 (${failure("요청", sent.status, sent.errorCode)})`);
    return { incidentId: null, outcome: "REJECTED" };
  }
  const incidentId = sent.incidentId;
  if (sent.isMerged) {
    log(`진행 중인 사건 ${incidentId}에 도움 요청을 기록하고 바로 119로 넘겼습니다 (취소할 수 없음)`);
    return { incidentId, outcome: "MERGED" };
  }
  log(`도움 요청 접수: 사건 ${incidentId}, 취소 마감 ${sent.cancelDeadlineAt ?? "없음"}`);

  if (options.scenario.name === "cancel") {
    await clock.sleep(HELP_CANCEL_AFTER_SEC * 1000);
    const cancelled = await api.postCancellation(incidentId);
    if (!cancelled.isOk) {
      log(`취소가 받아들여지지 않았습니다 (${failure("취소", cancelled.status, cancelled.errorCode)})`);
      return { incidentId, outcome: "REJECTED" };
    }
    log(`취소함: 사건 상태 ${cancelled.incidentStatus}. 119는 가지 않습니다`);
    return { incidentId, outcome: "CANCELLED" };
  }

  // call: 취소 마감이 지나기를 기다린 뒤, 접수 결과가 `ACCEPTED`나 `FAILED`가 될 때까지 `GET /recipient-devices/me`로 봅니다.
  const deadline = sent.cancelDeadlineAt ? Date.parse(sent.cancelDeadlineAt) : clock.now().getTime();
  const watchUntil = Math.max(deadline, clock.now().getTime()) + HELP_CALL_WATCH_SEC * 1000;
  log("취소하지 않고 기다립니다. 취소 유예가 지나면 서버가 119(모의)로 넘깁니다");
  while (clock.now().getTime() < watchUntil) {
    if (aborted()) {
      return { incidentId, outcome: "ABORTED" };
    }
    await clock.sleep(HELP_POLL_SEC * 1000);
    const me = await api.getMe();
    const help = me.helpRequest;
    if (!me.isOk || help === null || help.incidentId !== incidentId) {
      continue;
    }
    if (help.callResult === "ACCEPTED") {
      log("119(모의) 접수 완료: 폰 화면은 이제 '119에 신고했습니다'를 보일 수 있습니다");
      return { incidentId, outcome: "CALL_ACCEPTED" };
    }
    if (help.callResult === "FAILED") {
      log("119(모의) 접수가 실패했습니다. 서버가 다시 시도합니다");
      return { incidentId, outcome: "CALL_FAILED" };
    }
  }
  log(`${HELP_CALL_WATCH_SEC}초 안에 접수 결과가 나오지 않았습니다. 서버의 119 접수 함수와 워커가 켜져 있는지 확인해 주세요`);
  return { incidentId, outcome: "CALL_PENDING" };
}
