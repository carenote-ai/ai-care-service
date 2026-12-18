// 사건·응답 통계 API의 요청·응답 형식 (명세 04 F-MON-04, 06장 2-6, 화면 `SW-040`, 이슈 #190).
// `GET /statistics`: 사회복지사(SW)만 부릅니다. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세 06장은 경로와 권한만 정하고 쿼리·응답 모양을 정하지 않아 이 파일에서 정한 것은 명세 반영 PR 전까지 `[제안]`입니다.
// - 쿼리 `from`(이상)·`to`(미만): 감지 시각(`detectedAt`) 기준, 오프셋을 붙인 ISO 8601. 둘 다 필수입니다("기간별" 통계).
// - 집계 범위: 호출한 사회복지사에게 배정된 대상자의 사건만. 테스트 사건(`isTest`)은 뺍니다(명세 06장 1). `isTest` 쿼리는 없습니다.
// - 이어 간 사건(F-ESC-08, 복구 뒤 이어 간 사건 = `resumedAt`이 있는 사건)은 `incidents.resumedCount`로 따로 세고 `responseTimes`에서 뺍니다.
//   사건 수·종류·결과·종료 단계에는 들어갑니다(그래야 `closing`의 합이 `incidents.total`과 맞습니다).
// - 응답 시간은 새 칼럼 없이 기존 발송·열람·조치 시각으로 계산합니다(구현 쪽 약속).
// - 응답에 대상자 이름·전화번호·주소 같은 개인정보와 사건 ID 목록을 싣지 않습니다. 숫자만 나갑니다.
import { z } from "zod";
import { DateTime } from "../common.js";

/** 쿼리. `from`은 `to`보다 앞이어야 합니다. */
export const StatisticsQuery = z
  .object({
    from: DateTime,
    to: DateTime,
  })
  .superRefine((query, ctx) => {
    if (Date.parse(query.from) >= Date.parse(query.to)) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "`to`는 `from`보다 뒤여야 합니다." });
    }
  });
export type StatisticsQuery = z.output<typeof StatisticsQuery>;
export type StatisticsQueryInput = z.input<typeof StatisticsQuery>;

/**
 * 시간(초) 분포. `count`는 계산에 쓴 사건 수이고 0이면 `averageSec`·`medianSec`은 `null`입니다.
 * 한 값이 아직 없는 사건(예: 열람 전)은 그 값의 `count`에서 빠집니다.
 */
export const StatisticsDuration = z.looseObject({
  count: z.number().int().nonnegative(),
  averageSec: z.number().nonnegative().nullable(),
  medianSec: z.number().nonnegative().nullable(),
});
export type StatisticsDuration = z.infer<typeof StatisticsDuration>;

/** 종류별 사건 수. 키는 `IncidentType` 전부(0이어도 나옵니다). */
export const StatisticsCountByType = z.looseObject({
  FALL: z.number().int().nonnegative(),
  HELP_REQUEST: z.number().int().nonnegative(),
  LYING_LONG: z.number().int().nonnegative(),
});
export type StatisticsCountByType = z.infer<typeof StatisticsCountByType>;

/** 결과별 사건 수. 키는 `IncidentOutcome` 전부와 아직 분류하지 않은 `UNCLASSIFIED`(합이 `incidents.total`). */
export const StatisticsCountByOutcome = z.looseObject({
  REAL_FALL: z.number().int().nonnegative(),
  FALSE_ALARM: z.number().int().nonnegative(),
  OTHER: z.number().int().nonnegative(),
  UNCLASSIFIED: z.number().int().nonnegative(),
});
export type StatisticsCountByOutcome = z.infer<typeof StatisticsCountByOutcome>;

/** 단계별 종료 한 칸: 건수와 전체 사건 수 대비 비율(0~1). 전체가 0건이면 비율은 `null`입니다. */
export const StatisticsClosingShare = z.looseObject({
  count: z.number().int().nonnegative(),
  ratio: z.number().min(0).max(1).nullable(),
});
export type StatisticsClosingShare = z.infer<typeof StatisticsClosingShare>;

export const StatisticsResponse = z.looseObject({
  /** 요청한 기간을 그대로 돌려줍니다. */
  period: z.looseObject({ from: DateTime, to: DateTime }),
  incidents: z.looseObject({
    /** 기간 안에 감지한 사건 수(테스트 사건 제외, 배정 대상자 범위). 이어 간 사건 포함. */
    total: z.number().int().nonnegative(),
    byType: StatisticsCountByType,
    byOutcome: StatisticsCountByOutcome,
    /** 복구 뒤 이어 간 사건 수(`total`의 일부). 응답 시간에서는 빠집니다. */
    resumedCount: z.number().int().nonnegative(),
    /**
     * 오탐률 = 오탐(`FALSE_ALARM`) ÷ 결과를 분류한 사건(`UNCLASSIFIED` 제외). 분류한 사건이 없으면 `null`.
     * 0~1 사이의 비율입니다.
     */
    falseAlarmRate: z.number().min(0).max(1).nullable(),
  }),
  /** 응답 시간(이어 간 사건 제외). 발송 → 열람, 발송 → 조치. */
  responseTimes: z.looseObject({
    sentToRead: StatisticsDuration,
    sentToAction: StatisticsDuration,
  }),
  /**
   * 단계별 종료. 한 사건은 정확히 한 칸에 들어가 네 칸의 `count` 합이 `incidents.total`과 같습니다.
   * `FIRST_STEP`: 1차 담당자 단계에서 끝남, `SECOND_STEP`: 2차에서 끝남, `CALL_119`: 119 전환, `OPEN`: 아직 끝나지 않음.
   */
  closing: z.looseObject({
    FIRST_STEP: StatisticsClosingShare,
    SECOND_STEP: StatisticsClosingShare,
    CALL_119: StatisticsClosingShare,
    OPEN: StatisticsClosingShare,
  }),
  /** 사건 보고서 승인까지 걸린 시간(보고서 생성 → 승인). 승인한 보고서만 셉니다. */
  reportApproval: StatisticsDuration,
});
export type StatisticsResponse = z.infer<typeof StatisticsResponse>;
