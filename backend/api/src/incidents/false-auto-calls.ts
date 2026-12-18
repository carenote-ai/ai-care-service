import type { DetectionConfig, Logger, SendOpsAlert } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { sql } from "drizzle-orm";

// 잘못된 자동 신고 집계 (명세 03 F-INC-04 6번, 02 F-RCP-02 5번, 부록 B 354번 `[제안]`, 회의1202 32번 보안 확인 전, 이슈 #677).
//
// 한 건으로 세는 사건:
// - 119(모의) 자동 신고가 나간 사건: 접수 기록(`emergency_calls`)이 있고 `trigger`가 `MANUAL`이 아님(6장 3-4 "`MANUAL`은 담당자의 119 신고, 그 밖은 자동 신고")
// - 결과 분류가 오탐(`incidents.outcome = 'FALSE_ALARM'`). 오탐 조치(`FALSE_ALARM`)는 결과 분류를 자동으로 채우므로(F-INC-04 5번) 둘 다 이 칸으로 봅니다.
//   오탐 취소로 다시 열면 자동 기록이 지워져(F-INC-09) 세지 않습니다.
// - 오탐으로 분류한 때(`incidents.outcome_at`)가 최근 `alert.false_call_window_day`일 안
// - 테스트 사건(`is_test`)과 관리자 모의 낙상 사건(`mock_fall_scenario`)은 뺍니다(부록 B 296번).

export interface FalseAutoCallCount {
  /** 기간 안의 잘못된 자동 신고 수 */
  count: number;
  /** `count`가 `alert.false_call_alert_count` 이상이면 참 */
  isWarning: boolean;
  /** 지금 기간의 번호(DB 시각을 일로 센 값을 기간 일수로 나눈 몫). 운영 알림의 중복 방지 구분 값으로 씁니다. */
  window: string;
}

export async function countFalseAutoCalls(
  db: Pick<DbExecutor, "execute">,
  recipientId: string,
  config: Pick<DetectionConfig, "alert">,
): Promise<FalseAutoCallCount> {
  const { false_call_window_day: windowDay, false_call_alert_count: threshold } = config.alert;
  const result = await db.execute<{ n: string | number; w: string | number }>(sql`
    SELECT
      (SELECT count(*) FROM incidents i
        WHERE i.recipient_id = ${recipientId}
          AND i.is_test = false
          AND i.mock_fall_scenario IS NULL
          AND i.outcome = 'FALSE_ALARM'
          AND i.outcome_at > now() - make_interval(days => ${windowDay}::int)
          AND EXISTS (SELECT 1 FROM emergency_calls c WHERE c.incident_id = i.id AND c.trigger <> 'MANUAL')) AS n,
      floor(extract(epoch FROM now()) / (86400 * ${windowDay}::int))::bigint AS w`);
  const row = result.rows[0];
  const count = Number(row?.n ?? 0);
  return { count, isWarning: count >= threshold, window: String(row?.w ?? "0") };
}

export interface FalseAutoCallCheckDeps {
  db: Pick<DbExecutor, "execute">;
  config: Pick<DetectionConfig, "alert">;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

/**
 * 오탐 조치(`FALSE_ALARM`)나 결과 분류 오탐 저장이 커밋된 뒤 부릅니다. 그 대상자의 잘못된 자동 신고가 기준 이상이면
 * 운영 알림 `FALSE_AUTO_CALL_REPEATED`를 보냅니다(F-NTF-05). 내용은 대상자 번호(ID)와 사유 `FALSE_AUTO_CALLS_{건수}`뿐이고 이름·전화번호는 없습니다.
 * 중복 방지 구분 값은 기간 창 번호 `W{n}`이라 같은 대상자에 창마다 한 번만 갑니다(점검·요청이 여러 곳에서 와도 키를 먼저 기록한 곳만 보냄).
 * 세기·보내기에 실패해도 던지지 않습니다. 조치·결과 분류의 응답과 처리는 바꾸지 않습니다.
 */
export function createFalseAutoCallCheck(deps: FalseAutoCallCheckDeps) {
  return async function checkFalseAutoCalls(recipientId: string, traceId: string): Promise<void> {
    try {
      const { count, isWarning, window } = await countFalseAutoCalls(deps.db, recipientId, deps.config);
      if (!isWarning) {
        return;
      }
      await deps.sendOpsAlert({
        kind: "FALSE_AUTO_CALL_REPEATED",
        subjectId: recipientId,
        reason: `FALSE_AUTO_CALLS_${count}`,
        discriminator: `W${window}`,
        traceId,
      });
    } catch (error) {
      deps.logger.error("잘못된 자동 신고를 세지 못함", { traceId, recipientId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
}

export type CheckFalseAutoCalls = ReturnType<typeof createFalseAutoCallCheck>;
