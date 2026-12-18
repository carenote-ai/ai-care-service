import { randomUUID } from "node:crypto";
import { idempotencyKey } from "@ai-care/contracts";
import { createEnvelope } from "@ai-care/shared/queue";
import { QUEUE_PREFIX } from "./env.js";
import { sendQueueMessage } from "./infra.js";
import { mark, runSimulator, waitFor, type Scenario, type ScenarioContext } from "./scenarios.js";

// 활동 요약 통합 시험 (이슈 #117, 명세 02 F-OPS-08, 03 F-DET-06, 04 F-RPT-01).
// 시뮬레이터의 `simulate activity`(시드의 안방·거실 기기)를 보내고,
// 그날 집계(`GET /recipients/{recipientId}/activity`)와 일일 리포트 본문(`reports.content.activity`)이 각본과 같은지 봅니다.
// 기능 코드는 부르지 않고, 리포트 생성만 보고서 큐에 `REPORT_GENERATE`를 바로 넣어 워커가 만들게 합니다.

export interface PostureMinutes {
  standing: number;
  sitting: number;
  lying: number;
  absent: number;
}

/**
 * 시뮬레이터의 안방·거실 1시간 모양을 합친 자세별 분(`tools/device-simulator/src/activity.ts`의 `ACTIVITY_PROFILES` 설명).
 * 같은 1분을 두 카메라가 보면 더 오래 보인 카메라 하나만 셉니다(F-DET-06 3번). 모양이 바뀌면 이 값도 고칩니다.
 */
export const SEED_HOUR_MINUTES: PostureMinutes = { standing: 5, sitting: 25, lying: 20, absent: 10 };

const HOUR_MS = 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * HOUR_MS;

/** 시뮬레이터와 같은 규칙: 지금 바로 앞의 끝난 1시간부터 거슬러 `hours`개의 시작 시각(오래된 것부터). */
export function sentHourStarts(now: Date, hours: number): Date[] {
  const currentHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  return Array.from({ length: hours }, (_, i) => new Date(currentHour - (hours - i) * HOUR_MS));
}

/** 한국 시간 날짜 `YYYY-MM-DD` */
export function kstDate(at: Date): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 보낸 1시간 묶음 가운데 그 날짜(한국 시간)에 든 것만큼의 자세별 분. 1시간 경계는 한국 시간과 UTC가 같아 묶음은 날짜를 걸치지 않습니다. */
export function expectedMinutes(hourStarts: readonly Date[], date: string): PostureMinutes {
  const count = hourStarts.filter((start) => kstDate(start) === date).length;
  return {
    standing: SEED_HOUR_MINUTES.standing * count,
    sitting: SEED_HOUR_MINUTES.sitting * count,
    lying: SEED_HOUR_MINUTES.lying * count,
    absent: SEED_HOUR_MINUTES.absent * count,
  };
}

const POSTURES = ["standing", "sitting", "lying", "absent"] as const;

/** 다른 자세만 `자세 기대→실제`로 돌려줍니다. 같으면 빈 배열입니다. */
export function diffMinutes(expected: PostureMinutes, actual: PostureMinutes | null | undefined): string[] {
  return POSTURES.filter((key) => actual?.[key] !== expected[key]).map((key) => `${key} ${expected[key]}→${actual?.[key] ?? "없음"}`);
}

export const formatMinutes = (m: PostureMinutes | null | undefined): string =>
  m ? `서 있음 ${m.standing}분, 앉음 ${m.sitting}분, 누움 ${m.lying}분, 화면에 없음 ${m.absent}분` : "없음";

/** 역할별 시드 비밀번호 환경변수(`buildChildEnv`가 실행마다 채움) */
const PASSWORD_KEY_BY_ROLE: Record<string, string> = {
  CARE_WORKER: "SEED_CARE_WORKER_PASSWORD",
  SOCIAL_WORKER: "SEED_SOCIAL_WORKER_PASSWORD",
};

/** 시드 대상자의 1차 담당자로 로그인해 접근 토큰을 받습니다. 토큰과 비밀번호는 출력하지 않습니다. */
async function loginFirstAssignee(ctx: ScenarioContext): Promise<string> {
  const user = (await ctx.db.query<{ login_id: string; role: string }>("SELECT login_id, role FROM users WHERE id = $1", [ctx.seed.firstUserId])).rows[0];
  const password = user ? ctx.env[PASSWORD_KEY_BY_ROLE[user.role] ?? ""] : undefined;
  if (!user || !password) {
    throw new Error("시드 대상자의 1차 담당자(생활지원사·사회복지사)를 찾지 못했습니다");
  }
  const response = await fetch(`${ctx.apiUrl}/api/v1/auth/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ loginId: user.login_id, password, clientType: "CARE_APP" }),
  });
  const body = (await response.json().catch(() => null)) as { data?: { accessToken?: string }; error?: { code?: string } } | null;
  if (!response.ok || !body?.data?.accessToken) {
    throw new Error(`1차 담당자 로그인 실패(HTTP ${response.status}, ${body?.error?.code ?? "-"})`);
  }
  return body.data.accessToken;
}

/** 그날 집계. API가 답하지 않으면 던집니다. */
async function fetchActivity(ctx: ScenarioContext, token: string, date: string): Promise<PostureMinutes> {
  const response = await fetch(`${ctx.apiUrl}/api/v1/recipients/${ctx.seed.recipientId}/activity?date=${date}`, { headers: { authorization: `Bearer ${token}` } });
  const body = (await response.json().catch(() => null)) as { data?: { postureMinutes?: PostureMinutes }; error?: { code?: string } } | null;
  if (!response.ok || !body?.data?.postureMinutes) {
    throw new Error(`활동 요약 조회 실패(HTTP ${response.status}, ${body?.error?.code ?? "-"})`);
  }
  return body.data.postureMinutes;
}

/** 1시간 각본: 보내기 전보다 그날 자세별 시간이 1시간 모양만큼 늘어남. 완료 조건 1 */
const activityHourScenario: Scenario = {
  name: "activity-hour",
  title: "활동 요약 1시간 → 그날 자세별 시간이 늘어남",
  async run(ctx) {
    const token = await loginFirstAssignee(ctx);
    const [hourStart] = sentHourStarts(new Date(), 1);
    const date = kstDate(hourStart!);
    const before = await fetchActivity(ctx, token, date);
    const code = await runSimulator(ctx, "activity-hour", ["activity", "--hours", "1"]);
    const after = await fetchActivity(ctx, token, date);
    const delta: PostureMinutes = {
      standing: after.standing - before.standing,
      sitting: after.sitting - before.sitting,
      lying: after.lying - before.lying,
      absent: after.absent - before.absent,
    };
    const wrong = diffMinutes(SEED_HOUR_MINUTES, delta);
    const checks = [
      mark(code === 0, `안방·거실 ${hourStart!.toISOString()} 1시간분 보냄 (시뮬레이터 종료 코드 ${code})`),
      mark(wrong.length === 0, `${date} 늘어난 시간: ${formatMinutes(delta)}${wrong.length ? ` (어긋남: ${wrong.join(", ")})` : ""}`),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks };
  },
};

interface ReportRow {
  status: string;
  activity: PostureMinutes | null;
}

async function dailyReport(ctx: ScenarioContext, date: string): Promise<ReportRow | null> {
  const result = await ctx.db.query<{ status: string; activity: PostureMinutes | null }>(
    "SELECT status, content->'activity'->'postureMinutes' AS activity FROM reports WHERE type = 'DAILY' AND recipient_id = $1 AND report_date = $2",
    [ctx.seed.recipientId, date],
  );
  return result.rows[0] ?? null;
}

/** 보고서 큐에 그날 판 1 생성 작업을 넣습니다. 정해진 시각 작업(#153)과 같은 메시지입니다. */
async function requestDailyReport(ctx: ScenarioContext, date: string): Promise<void> {
  const message = createEnvelope({
    type: "REPORT_GENERATE",
    idempotencyKey: idempotencyKey.reportGenerateDaily(ctx.seed.recipientId, date, 1),
    traceId: randomUUID(),
    payload: { reportType: "DAILY", recipientId: ctx.seed.recipientId, date, revision: 1 },
  });
  await sendQueueMessage(ctx.env.SQS_ENDPOINT!, `${QUEUE_PREFIX}-report`, JSON.stringify(message));
}

/**
 * 하루치 각본: 지난 24시간분을 보내고 오늘(한국 시간) 일일 리포트를 바로 만들어, 집계와 리포트의 자세별 시간이 각본과 같은지 봅니다. 완료 조건 2
 * 오늘 날짜를 쓰는 까닭: 워커가 켜질 때 정해진 시각 작업(#153)이 어제까지의 판 1 작업을 이미 처리해(자료 없음) 같은 중복 방지 키를 다시 넣을 수 없습니다.
 */
const activityDayScenario: Scenario = {
  name: "activity-day",
  title: "활동 요약 하루치 → 일일 리포트 활동 자료가 각본과 같음",
  async run(ctx) {
    const now = new Date();
    const date = kstDate(now);
    const expected = expectedMinutes(sentHourStarts(now, 24), date);
    if (expected.absent === 0) {
      return { isPassed: false, checks: [mark(false, "한국 시간 0시대에는 오늘 끝난 1시간이 없어 확인할 수 없습니다. 1시가 지난 뒤 다시 돌리세요")] };
    }
    const token = await loginFirstAssignee(ctx);
    const code = await runSimulator(ctx, "activity-day", ["activity", "--hours", "24"]);
    const aggregate = await fetchActivity(ctx, token, date);
    await requestDailyReport(ctx, date);
    const report = await waitFor(() => dailyReport(ctx, date), (r) => r !== null && r.status !== "GENERATING", 60);
    const aggregateWrong = diffMinutes(expected, aggregate);
    const reportWrong = diffMinutes(expected, report?.activity);
    const checks = [
      mark(code === 0, `안방·거실 지난 24시간분 보냄 (시뮬레이터 종료 코드 ${code})`),
      `   각본(${date}): ${formatMinutes(expected)}`,
      mark(aggregateWrong.length === 0, `집계(GET activity): ${formatMinutes(aggregate)}${aggregateWrong.length ? ` — 집계에서 어긋남: ${aggregateWrong.join(", ")}` : ""}`),
      mark(report?.status === "PENDING_REVIEW", `일일 리포트 상태 PENDING_REVIEW (지금 ${report?.status ?? "없음"})`),
      mark(
        report !== null && reportWrong.length === 0,
        `리포트 활동 자료: ${formatMinutes(report?.activity)}${reportWrong.length ? ` — ${aggregateWrong.length ? "집계부터" : "리포트에서"} 어긋남: ${reportWrong.join(", ")}` : ""}`,
      ),
    ];
    return { isPassed: checks.every((c) => !c.startsWith("❌")), checks };
  },
};

export const ACTIVITY_SCENARIOS: readonly Scenario[] = [activityHourScenario, activityDayScenario];
