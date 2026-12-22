// 관리자 개요 API의 요청·응답 형식 (명세 02 F-ADM-01·F-OPS-04 5번, 06장, 화면 `AD-010`, 이슈 #191).
// `GET /admin/overview`: 관리자(AD)만 부릅니다. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세는 경로와 표시 항목만 정하고 쿼리·응답 모양을 정하지 않아 이 파일에서 정한 것은 명세 반영 PR 전까지 `[제안]`입니다.
// - 쿼리 `includeTest`: 사건 수치에 테스트 사건을 **더할지**. 기본 `false`(뺌, 06장 1 테스트 구분). 기기·가입·담당자 수치에는 영향이 없습니다.
//   사건·보고서 목록의 `isTest`(true = 테스트 사건만)와 뜻이 달라 이름을 달리 씁니다. `[제안]`
// - 집계 범위: 호출한 관리자의 기관(기관이 없는 관리자는 전체)입니다. 사건 목록(`GET /incidents`)과 같습니다. `[제안]`
// - "오늘"은 서버가 DB 시각 기준 한국 시간(KST) 오늘 0시 이상, 내일 0시 미만으로 정하고 `today`로 돌려줍니다. 사건은 감지 시각(`detectedAt`) 기준입니다. `[제안]`
// - 응답에 대상자·담당자 이름·전화번호·주소와 사건·사용자 ID 목록을 싣지 않습니다. 숫자와 시각만 나갑니다.
// - 이 화면은 조치·재배정을 하지 않으므로 쓰기 요청이 없습니다.
import { z } from "zod";
import { DateOnly, DateTime } from "../common.js";

/** 쿼리. `includeTest`는 사건 수치(오늘의 사건, 진행 중, 이어 간, 마감이 지난)에만 쓰입니다. */
export const AdminOverviewQuery = z.object({
  includeTest: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((value) => value === "true")])
    .default(false),
});
export type AdminOverviewQuery = z.output<typeof AdminOverviewQuery>;
export type AdminOverviewQueryInput = z.input<typeof AdminOverviewQuery>;

const Count = z.number().int().nonnegative();

/** 오늘의 사건 수, 상태별. 키는 `IncidentStatus` 전부(0이어도 나옵니다)이고 합이 `total`입니다. */
export const AdminOverviewIncidentsByStatus = z.looseObject({
  NOTIFYING_1ST: Count,
  NOTIFYING_2ND: Count,
  RECOVERY_PENDING: Count,
  ESCALATED_119: Count,
  RESOLVED: Count,
  DISMISSED: Count,
});
export type AdminOverviewIncidentsByStatus = z.infer<typeof AdminOverviewIncidentsByStatus>;

/** 일일 리포트 배치 진행률. 대상 날짜의 보고서 작업 수와 만든 수. 대상이 0이면 `ratio`는 `null`. */
export const AdminOverviewDailyReportBatch = z.looseObject({
  /** 가장 최근 대상 날짜(전날분). `[제안]` */
  targetDate: DateOnly,
  total: Count,
  created: Count,
  ratio: z.number().min(0).max(1).nullable(),
});
export type AdminOverviewDailyReportBatch = z.infer<typeof AdminOverviewDailyReportBatch>;

/** 서버 재기동 뒤 처리 결과(F-OPS-04 5번). 기록이 아직 없으면 응답의 `lastRestartResult`가 `null`. */
export const AdminOverviewRestartResult = z.looseObject({
  at: DateTime,
  republishedTimerCount: Count,
  resumedIncidentCount: Count,
  createdReportJobCount: Count,
});
export type AdminOverviewRestartResult = z.infer<typeof AdminOverviewRestartResult>;

export const AdminOverviewResponse = z
  .looseObject({
    /** 오늘로 본 구간. `from` 이상, `to` 미만. */
    today: z.looseObject({ from: DateTime, to: DateTime }),
    /** 요청 쿼리를 그대로 돌려줍니다. */
    includeTest: z.boolean(),
    incidents: z.looseObject({
      /** 오늘 감지한 사건 수. */
      total: Count,
      byStatus: AdminOverviewIncidentsByStatus,
      /** 지금 진행 중인 사건 수(오늘 감지 여부와 상관없음). 상태 `NOTIFYING_1ST`·`NOTIFYING_2ND`·`RECOVERY_PENDING`·`ESCALATED_119`(119 전환 뒤 끝내기 전). `[제안]` */
      inProgress: Count,
      /** 복구 뒤 이어 간 사건 수(오늘 감지분, F-ESC-08). */
      resumedCount: Count,
      /** 다음 동작의 마감 시각이 지났는데 아직 진행 중인 사건 수(지금 기준). 119 전환(`ESCALATED_119`) 사건은 넣지 않습니다. `[제안]` */
      overdueCount: Count,
    }),
    devices: z.looseObject({
      online: Count,
      offline: Count,
    }),
    /** 승인 대기 가입 수. */
    pendingSignupCount: Count,
    /** 푸시 발송 실패 수(오늘 감지한 사건의 알림 중 상태 `FAILED`, 사건 수치와 같은 테스트 규칙). `[제안]` */
    failedPushCount: Count,
    /** 큐에 남은 작업 수. 큐 속성을 읽을 수 없으면 `null`(인프라 권한 확인 전). */
    queueBacklogCount: Count.nullable(),
    assignees: z.looseObject({
      /** 수신 불가인 1·2차 담당자 수(F-RCP-03 5번). */
      unreachableCount: Count,
      /** 마지막 접속이 `auth.inactive_warn_day`를 넘은 1·2차 담당자 수(F-AUTH-06 6번). */
      inactiveCount: Count,
    }),
    dailyReportBatch: AdminOverviewDailyReportBatch.nullable(),
    lastRestartResult: AdminOverviewRestartResult.nullable(),
  })
  .superRefine((value, ctx) => {
    const s = value.incidents.byStatus;
    const sum = s.NOTIFYING_1ST + s.NOTIFYING_2ND + s.RECOVERY_PENDING + s.ESCALATED_119 + s.RESOLVED + s.DISMISSED;
    if (sum !== value.incidents.total) ctx.addIssue({ code: "custom", path: ["incidents", "byStatus"], message: "상태별 사건 수의 합이 `total`과 같아야 합니다." });
    if (value.incidents.resumedCount > value.incidents.total) ctx.addIssue({ code: "custom", path: ["incidents", "resumedCount"], message: "`resumedCount`는 `total`을 넘을 수 없습니다." });
    const batch = value.dailyReportBatch;
    if (batch && batch.created > batch.total) ctx.addIssue({ code: "custom", path: ["dailyReportBatch", "created"], message: "만든 수는 대상 수를 넘을 수 없습니다." });
  });
export type AdminOverviewResponse = z.infer<typeof AdminOverviewResponse>;
