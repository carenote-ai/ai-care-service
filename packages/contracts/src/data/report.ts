// 보고서 본문 `reports.content`와 LLM 출력 (명세 6장 8-1·8-2, F-RPT-01~03).
import { z } from "zod";
import { IncidentOutcome, IncidentStatus, IncidentType } from "../enums/index.js";
import { DateTime, Uuid } from "../common.js";
import { Emotion, Health, MealStatus, Medication } from "../visit-log/index.js";

/** 문장의 출처 표시 `[자동]`·`[입력]`·`[AI]` (F-RPT-04 3번). */
export const TextSource = z.enum(["AUTO", "INPUT", "AI"]);
export type TextSource = z.infer<typeof TextSource>;

export const SourcedText = z.looseObject({ text: z.string(), source: TextSource });
export type SourcedText = z.infer<typeof SourcedText>;

/** 입력이 없는 항목의 값. 화면에는 "기록 없음". */
export const NO_RECORD = "NO_RECORD";
const orNoRecord = <T extends z.ZodType>(schema: T) => z.union([schema, z.literal(NO_RECORD)]);

/** 이상 소견 코드 (부록 B 213번). `LYING_DOUBLED`는 `P1`. */
export const AnomalyCode = z.enum([
  "INCIDENT_TODAY",
  "HEALTH_ABNORMAL",
  "MEDICATION_MISSED",
  "MEAL_SKIPPED",
  "EMOTION_CONCERN",
  "CALL_UNANSWERED",
  "VOICE_ABNORMAL",
  "SPECIAL_NOTE",
  "LOW_UPTIME",
  "AI_GENERATION_FAILED",
  "LYING_DOUBLED",
]);
export type AnomalyCode = z.infer<typeof AnomalyCode>;

/**
 * 일일 리포트에 적는 사건의 처리(어떻게 끝났나). 사건 목록의 조치·119 접수 사유·재확인 결과에서 코드가 고릅니다.
 * 119 접수가 있으면 그 사유가 먼저이고, 없으면 담당자 조치, 그다음 회복·오탐 종료 순입니다. 아무것도 없으면 `PENDING`(조치 전).
 */
export const IncidentHandling = z.enum([
  "ON_SITE",
  "FALSE_ALARM",
  "CALL_119_MANUAL",
  "CALL_119_NO_RESPONSE",
  "CALL_119_UNOBSERVED",
  "CALL_119_HELP_REQUEST",
  "RECOVERED",
  "PENDING",
]);
export type IncidentHandling = z.infer<typeof IncidentHandling>;

export const PostureMinutes = z.looseObject({
  standing: z.number().nonnegative(),
  sitting: z.number().nonnegative(),
  lying: z.number().nonnegative(),
  absent: z.number().nonnegative(),
});

// ── 8-1 일일 케어 리포트 본문 ─────────────────────────────────────────

export const DailyReportContent = z.looseObject({
  /** 구성 0 머리말: 6하원칙 한 줄씩 (코드). */
  header: z.looseObject({
    who: z.string(),
    when: z.string(),
    where: z.array(z.string()),
    what: z.string(),
    how: z.string(),
    why: z.string(),
  }),
  /** 구성 1 오늘의 한 줄 요약 (LLM). */
  summaryLine: SourcedText,
  /** 구성 2 종합 상태. 입력이 없으면 `NO_RECORD`. `activity`의 값 목록은 명세에 없어 문자열로 둡니다. */
  overallStatus: z.looseObject({
    activity: z.string(),
    health: orNoRecord(Health),
    meal: orNoRecord(MealStatus),
    mealCount: z.number().int().nonnegative().nullable(),
    medication: orNoRecord(Medication),
    emotion: orNoRecord(Emotion),
  }),
  /** 구성 3 활동 요약 (코드). */
  activity: z.looseObject({
    /** 그날 활동 요약 묶음이 하나도 없으면 `null`("기록 없음"), 하나라도 있으면 숫자(0 포함). */
    postureMinutes: PostureMinutes.nullable(),
    byCamera: z.array(
      z.looseObject({
        deviceId: Uuid,
        label: z.string(),
        activeMinutes: z.number().nonnegative(),
        uptimePct: z.number().min(0).max(100),
        detectableMinutes: z.number().nonnegative(),
      }),
    ),
    hourly: z.array(z.looseObject({ hour: z.number().int().min(0).max(23), activityIndex: z.number().nonnegative() })),
    /** 평소 대비 (`P1`, F-RPT-11). 없으면 `null` (부록 B 213번). */
    baseline: z
      .looseObject({
        days: z.number().int().positive(),
        postureMinutesAvg: PostureMinutes,
        lyingRatio: z.number().nonnegative(),
      })
      .nullable(),
  }),
  /** 구성 4 안부확인 기록 (표는 코드, 업무내용은 LLM). */
  visitLogs: z.array(
    z.looseObject({
      visitLogId: Uuid,
      serviceName: z.string(),
      startTime: z.string().nullable(),
      endTime: z.string().nullable(),
      durationMin: z.number().int().nonnegative().nullable(),
      workSummary: SourcedText,
    }),
  ),
  /** 구성 5 이상 징후. */
  anomalies: z.array(
    z.looseObject({
      code: AnomalyCode,
      at: z.string().nullable(),
      /** 가리키는 대상 종류. 명세 8-1 예시는 `VISIT_LOG`이고 다른 값은 정하지 않아 문자열로 둡니다. */
      refType: z.string().nullable(),
      refId: Uuid.nullable(),
      text: z.string(),
    }),
  ),
  /** 구성 6 낙상 의심 이벤트. */
  incidents: z.array(
    z.looseObject({
      incidentId: Uuid,
      displayNo: z.string(),
      type: IncidentType,
      outcome: IncidentOutcome.nullable(),
      reportId: Uuid.nullable(),
      /** 아래 셋은 나중에 더한 필드라 그 전에 만든 보고서에는 없습니다. 감지 시각(오프셋을 붙인 ISO 8601). */
      detectedAt: DateTime.optional(),
      /** 보고서를 만든 때의 사건 상태. */
      status: IncidentStatus.optional(),
      handling: IncidentHandling.optional(),
    }),
  ),
  /** 구성 7 권고 사항 (LLM). `basis`는 근거 ID. */
  recommendations: z.array(z.looseObject({ text: z.string(), basis: z.array(z.string()) })),
  /** 보호자용으로 따로 생성한 문장 (F-RPT-02). 보호자 전달본은 이 값과 허용 목록의 필드로만 만듭니다. */
  guardian: z.looseObject({ summaryLine: z.string(), recommendations: z.array(z.string()) }),
});
export type DailyReportContent = z.infer<typeof DailyReportContent>;

// ── 사건 보고서 본문 (F-RPT-03 구성 0~7, 부록 B 216번) ──────────────────
// 키만 정해져 있고 4번(`accident`) 말고는 안쪽 필드가 명세에 없습니다. 안쪽은 F-RPT-03 이슈가 채웁니다.

const section = z.looseObject({});

export const IncidentReportContent = z.looseObject({
  /** 0 6하원칙 요약 (LLM). */
  summary: section,
  /** 1 수행기관 정보. */
  agency: section,
  /** 2 대상자 인적사항. 상세 주소는 넣지 않습니다(읍·면·동까지). */
  recipient: section,
  /** 3 생활환경·비상연락망. */
  environment: section,
  /** 4 사고경위·조치사항. */
  accident: z.looseObject({
    accidentTypes: z.array(z.string()),
    place: z.string().nullable(),
    occurredAt: DateTime,
    cause: z.string().nullable(),
    foundAt: DateTime,
    foundBy: z.string(),
    timeline: z.array(z.unknown()),
    actions: z.array(z.unknown()),
    plan: SourcedText.nullable(),
    hospital: z.string().nullable(),
    guardianContactResult: z.string().nullable(),
  }),
  /** 5 감지 근거. */
  evidence: section,
  /** 6 담당자 판단. */
  judgement: section,
  /** 7 결과 확인. */
  result: section,
  /** 보호자용으로 따로 만든 문장. */
  guardian: section,
});
export type IncidentReportContent = z.infer<typeof IncidentReportContent>;

// ── 8-2 LLM 출력 ──────────────────────────────────────────────────────
// `basis`의 ID가 입력에 없으면 그 문장만 버립니다(부록 B 248번). 형식이 맞지 않으면 한 번 더 요청합니다.

export const DailyReportLlmOutput = z.object({
  summaryLine: z.string(),
  visitLogSummaries: z.array(z.object({ visitLogId: z.string(), text: z.string() })),
  anomalyTexts: z.array(z.object({ code: AnomalyCode, text: z.string(), basis: z.array(z.string()) })),
  recommendations: z.array(z.object({ text: z.string(), basis: z.array(z.string()) })),
});
export type DailyReportLlmOutput = z.infer<typeof DailyReportLlmOutput>;

export const GuardianLlmOutput = z.object({
  summaryLine: z.string(),
  recommendations: z.array(z.string()),
});
export type GuardianLlmOutput = z.infer<typeof GuardianLlmOutput>;
