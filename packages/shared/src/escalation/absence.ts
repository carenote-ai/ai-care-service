import { and, gt, inArray, lte } from "drizzle-orm";
import { userAbsences } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import type { IncidentRow } from "./phase-registry.js";
import { escalateToSecond, type StepTimeoutConfig } from "./step-timeout.js";

// 담당자 부재(명세 02 F-RCP-06, v0.12 `[제안]`, 부록 B 101·179번, 이슈 #194).
//   - 1차만 부재: 1차에게도 알리고, 같은 시점에 2차에게도 알리며 2차 단계로 시작합니다(2차 확인 타이머가 바로 시작).
//   - 1·2차 모두 부재: 부재를 적용하지 않고 정상 체인으로 가며 운영에 알립니다(사람 단계 없이 119로 가지 않게).
//   - 2차만 부재: 부재를 적용하지 않고 정상 체인으로 갑니다(G-44).
// 부재인지는 지금(DB 시각)이 `starts_at` 이후이고 `ends_at` 전인지로 봅니다. 기간이 끝나면 따로 풀지 않아도 다음 사건부터 정상 체인입니다.

/** 그 가운데 지금 부재 중인 사용자. */
export async function findAbsentUsers(db: DbExecutor, userIds: readonly string[], now: Date): Promise<Set<string>> {
  if (userIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ userId: userAbsences.userId })
    .from(userAbsences)
    .where(and(inArray(userAbsences.userId, [...userIds]), lte(userAbsences.startsAt, now), gt(userAbsences.endsAt, now)));
  return new Set(rows.map((r) => r.userId));
}

/**
 * 1단계를 시작할 때 부재를 어떻게 적용할지.
 * - `FIRST_ABSENT`: 1차만 부재이고 2차가 있어 2차 단계로 바로 시작합니다.
 * - `ALL_ABSENT`: 1·2차 모두 부재라 정상 체인으로 가고 운영에 알립니다.
 * - `NONE`: 부재를 적용하지 않습니다(부재 없음, 2차만 부재, 1차가 없음, 1차가 부재인데 2차 배정이 없음).
 *   2차 배정이 없을 때 1차 부재를 적용하면 사람 단계 없이 재확인·119로 가므로 적용하지 않습니다.
 */
export type FirstStepAbsence = "NONE" | "FIRST_ABSENT" | "ALL_ABSENT";

export function decideFirstStepAbsence(assignees: { first: string | null; second: string | null }, absent: ReadonlySet<string>): FirstStepAbsence {
  const { first, second } = assignees;
  if (!first || !absent.has(first) || !second) {
    return "NONE";
  }
  return absent.has(second) ? "ALL_ABSENT" : "FIRST_ABSENT";
}

/** 1단계를 시작한 결과. 부르는 쪽은 실시간 알림의 단계와 커밋 뒤 운영 알림에 씁니다. */
export interface FirstStepOutcome {
  /** 사건이 이 트랜잭션에서 들어간 단계. 1차 부재로 2차 단계로 시작했으면 2입니다. */
  step: 1 | 2;
  /** 1·2차 모두 부재라 정상 체인으로 갔습니다. 커밋한 뒤 `absenceOpsAlert`로 운영에 알립니다. */
  isAllAbsent: boolean;
}

/**
 * 1단계 알림을 넣은 같은 트랜잭션에서 부릅니다. 사건은 `NOTIFYING_1ST`·1단계여야 합니다.
 * 1차만 부재이면 `escalateToSecond`(사유 `ABSENCE`)로 2차 알림과 2차 확인 타이머를 바로 넣습니다. 이미 넣은 1단계 확인 타이머는 만료돼도 단계가 맞지 않아 버려집니다.
 */
export async function applyFirstStepAbsence(
  ctx: OutboxContext,
  deps: { alert: Pick<StepTimeoutConfig, "read_timeout_sec">; logger: Logger },
  incident: Pick<IncidentRow, "id" | "recipientId" | "traceId">,
  assignees: { first: string | null; second: string | null },
  at: Date,
): Promise<FirstStepOutcome> {
  const ids = [assignees.first, assignees.second].filter((v): v is string => v !== null);
  const decision = decideFirstStepAbsence(assignees, await findAbsentUsers(ctx.tx, ids, at));
  if (decision === "ALL_ABSENT") {
    deps.logger.warn("1·2차 담당자가 모두 부재라 부재를 적용하지 않고 정상 체인으로 감", { traceId: incident.traceId, incidentId: incident.id });
    return { step: 1, isAllAbsent: true };
  }
  if (decision === "FIRST_ABSENT") {
    const result = await escalateToSecond(ctx, deps, incident, at, "ABSENCE");
    return { step: result.kind === "ADVANCED" ? 2 : 1, isAllAbsent: false };
  }
  return { step: 1, isAllAbsent: false };
}

/** 1·2차 모두 부재일 때의 운영 알림(`ASSIGNEES_ALL_ABSENT`). 커밋한 뒤 보냅니다. 사건마다 한 번입니다. */
export function absenceOpsAlert(incident: Pick<IncidentRow, "id" | "traceId">): OpsAlertInput {
  return { kind: "ASSIGNEES_ALL_ABSENT", subjectId: incident.id, messageType: null, stage: 1, reason: "ALL_ASSIGNEES_ABSENT", traceId: incident.traceId };
}
