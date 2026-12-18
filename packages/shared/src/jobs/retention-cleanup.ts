import { and, eq, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { DetectionConfig } from "../config/schema.js";
import type { FieldCipher } from "../crypto/field-cipher.js";
import type { schema } from "../db/index.js";
import { deviceHeartbeats, documents, loginChallenges, serverAliveMarks, shadowFallRecords, users, visitLogs } from "../db/schema/index.js";
import type { DocumentStorage } from "../documents/storage.js";
import type { Logger } from "../logger.js";
import { CLIP_CLOSED_INCIDENT_STATUSES, clipExpiresAtSql } from "./clip-retention.js";
import { JOB_NAMES, runDailyJob, type JobRunOutcome } from "./job-runs.js";

// 보존 기간 삭제 (명세 07장 6, 02 F-OPS-04, 이슈 #153 할 일 7). 하루 한 번(`job_runs`의 `RETENTION_CLEANUP`) 돕니다.
// 사건·알림·보고서·감사 로그는 지우지 않습니다(공통 규약 9). 기간은 `retention.*`(섀도 기록만 `shadow.record_keep_day`) 설정 키로 읽고, 시각은 DB 시각(`now()`)으로 잽니다.
//
// 단계마다 따로 실행합니다. 한 단계가 실패해도(예: 권한 없음) 다른 단계는 계속하고, 실패한 단계는 결과의 `failedSteps`에 오류 종류만 남깁니다.
// 조건은 날마다 그대로라 실패한 단계는 다음 날 다시 시도됩니다.
//
// 1. heartbeat 이력: 받은 지 `retention.heartbeat_day`일이 지난 행
// 1-1. 서버 생존 신호(`server_alive_marks`, #766): 남긴 지 `retention.heartbeat_day`일이 지난 행. 가동률 계산이 heartbeat와 짝으로 보는 값이라 같은 기간을 씁니다.
// 1-2. 섀도 낙상 기록 전용 메시지(`shadow_fall_records`, #612): 받은 지 `shadow.record_keep_day`일이 지난 행. 1단계와 같은 방식입니다(7장 6, `[제안]` 보안 확인 전).
// 2. 관리자 로그인 인증번호: 만료된 지 `retention.admin_code_after_expire_hour`시간이 지난 행
// 3. 사건 직전 10초 좌표: 사건 보고서 승인 뒤 `retention.clip_after_report_day`일. 보고서가 없거나 승인 전이면 사건이 끝난 뒤(종료 시각, 없으면 마지막 조치 시각)
//    같은 날 수. 어떤 경우든 끝난 뒤 `retention.clip_max_after_close_day`일을 넘기지 않습니다(#639, `[제안]` 보안 확인 전).
//    규칙은 `clip-retention.ts` 하나이고 API의 좌표 조회(`GET /incidents/{id}/clips`의 `isExpired`)도 같은 규칙을 씁니다.
// 4. 업로드 PDF: 안부확인 기록이 확정된 지 `retention.pdf_after_confirm_day`일이 지난 문서의 원본과 추출 텍스트를 S3에서 지우고 `original_deleted_at`을 채웁니다.
//    추출 텍스트도 같은 내용이라 함께 지웁니다(명세 보존 표에는 원본만 있음, #153 PR 본문). 확정된 기록이 없는 문서는 기준이 명세에 없어 지우지 않습니다.
// 5. 탈퇴·삭제한 사용자: 이름·전화번호·로그인 ID를 알아볼 수 없게 바꿉니다. 명세는 "`retention.deleted_user_anonymize_day`일 안에"이므로
//    기한을 기다리지 않고 삭제 표시 뒤 첫 실행에서 바꿉니다. 전화번호 칸은 비울 수 없어 빈 값을 암호화해 덮고, 이메일은 비웁니다.
//
// 정기 워커는 S3 삭제와 전화번호 암호화 권한이 아직 없습니다(#482). 권한이 없으면 4·5단계만 실패로 남고 나머지는 돕니다.

/** 익명화한 사용자의 로그인 ID 앞부분. 이 값으로 이미 바꾼 사용자를 알아봅니다. */
export const ANONYMIZED_LOGIN_ID_PREFIX = "deleted-";
/** 익명화한 사용자의 이름 */
export const ANONYMIZED_USER_NAME = "탈퇴한 사용자";

type Db = Pick<NodePgDatabase<typeof schema>, "select" | "selectDistinct" | "insert" | "update" | "delete" | "execute">;

export type RetentionStep = "heartbeats" | "serverAliveMarks" | "shadowFallRecords" | "loginChallenges" | "incidentClips" | "documents" | "anonymizedUsers";

export interface RetentionCleanupResult extends Record<string, unknown> {
  /** 단계별로 지우거나 바꾼 행 수. 실패하거나 건너뛴 단계는 그 전까지 처리한 수 */
  counts: Record<RetentionStep, number>;
  /** 실패한 단계와 오류 종류. 오류 메시지 원문은 남기지 않습니다. */
  failedSteps: Array<{ step: RetentionStep; reason: string }>;
  /** 준비물(저장소·암호화)이 없어 건너뛴 단계 */
  skippedSteps: Array<{ step: RetentionStep; reason: "NO_STORAGE" | "NO_CIPHER" }>;
}

export interface RetentionCleanupDeps {
  db: Db;
  /** S3 `data` 버킷. 없으면 PDF 단계를 건너뜁니다. */
  storage: DocumentStorage | null;
  /** `_enc` 암호화. 없으면 사용자 익명화 단계를 건너뜁니다. */
  cipher: FieldCipher | null;
  config: Pick<DetectionConfig, "retention" | "shadow">;
  logger: Logger;
  /** 실행 기록에 쓰는 오늘 날짜(한국 시간 `YYYY-MM-DD`) */
  runDate: string;
  traceId?: string;
}

export async function runRetentionCleanupJob(deps: RetentionCleanupDeps): Promise<JobRunOutcome<RetentionCleanupResult>> {
  return runDailyJob({
    db: deps.db,
    logger: deps.logger,
    jobName: JOB_NAMES.RETENTION_CLEANUP,
    runDate: deps.runDate,
    ...(deps.traceId ? { traceId: deps.traceId } : {}),
    run: () => cleanupExpiredData(deps),
  });
}

/** 실행 기록 없이 보존 기간 삭제만 합니다. 시험과 `runRetentionCleanupJob`이 부릅니다. */
export async function cleanupExpiredData(deps: Omit<RetentionCleanupDeps, "runDate" | "traceId">): Promise<RetentionCleanupResult> {
  const { db, config, logger } = deps;
  const retention = config.retention;
  const result: RetentionCleanupResult = {
    counts: { heartbeats: 0, serverAliveMarks: 0, shadowFallRecords: 0, loginChallenges: 0, incidentClips: 0, documents: 0, anonymizedUsers: 0 },
    failedSteps: [],
    skippedSteps: [],
  };

  const step = async (name: RetentionStep, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      const reason = error instanceof Error ? error.name : "UNKNOWN";
      result.failedSteps.push({ step: name, reason });
      logger.error("보존 기간 삭제 단계가 실패함, 다른 단계는 계속함", { job: JOB_NAMES.RETENTION_CLEANUP, step: name, reason, done: result.counts[name] });
    }
  };

  await step("heartbeats", async () => {
    const deleted = await db
      .delete(deviceHeartbeats)
      .where(lt(deviceHeartbeats.receivedAt, sql`now() - make_interval(days => ${retention.heartbeat_day}::int)`));
    result.counts.heartbeats = deleted.rowCount ?? 0;
  });

  await step("serverAliveMarks", async () => {
    const deleted = await db
      .delete(serverAliveMarks)
      .where(lt(serverAliveMarks.aliveAt, sql`now() - make_interval(days => ${retention.heartbeat_day}::int)`));
    result.counts.serverAliveMarks = deleted.rowCount ?? 0;
  });

  await step("shadowFallRecords", async () => {
    const deleted = await db
      .delete(shadowFallRecords)
      .where(lt(shadowFallRecords.receivedAt, sql`now() - make_interval(days => ${config.shadow.record_keep_day}::int)`));
    result.counts.shadowFallRecords = deleted.rowCount ?? 0;
  });

  await step("loginChallenges", async () => {
    const deleted = await db
      .delete(loginChallenges)
      .where(lt(loginChallenges.expiresAt, sql`now() - make_interval(hours => ${retention.admin_code_after_expire_hour}::int)`));
    result.counts.loginChallenges = deleted.rowCount ?? 0;
  });

  await step("incidentClips", async () => {
    const closedAt = sql`(CASE WHEN i.status IN (${sql.join(
      CLIP_CLOSED_INCIDENT_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    )}) THEN COALESCE(i.closed_at, (SELECT max(a.acted_at) FROM incident_actions a WHERE a.incident_id = i.id)) END)`;
    const expiresAt = clipExpiresAtSql({ closedAt, approvedAt: sql`r.approved_at` }, retention);
    const deleted = await db.execute(sql`
      DELETE FROM incident_clips c
      USING incidents i
      LEFT JOIN reports r ON r.incident_id = i.id AND r.type = 'INCIDENT'
      WHERE c.incident_id = i.id
        AND ${expiresAt} <= now()
    `);
    result.counts.incidentClips = deleted.rowCount ?? 0;
  });

  if (deps.storage) {
    const storage = deps.storage;
    await step("documents", async () => {
      const expired = await db
        .selectDistinct({ id: documents.id, storageKey: documents.storageKey, textStorageKey: documents.textStorageKey })
        .from(documents)
        .innerJoin(visitLogs, eq(visitLogs.documentId, documents.id))
        .where(
          and(
            isNull(documents.originalDeletedAt),
            isNotNull(visitLogs.confirmedAt),
            lt(visitLogs.confirmedAt, sql`now() - make_interval(days => ${retention.pdf_after_confirm_day}::int)`),
          ),
        );
      for (const row of expired) {
        await storage.delete(row.storageKey);
        if (row.textStorageKey) {
          await storage.delete(row.textStorageKey);
        }
        await db
          .update(documents)
          .set({ originalDeletedAt: sql`now()` })
          .where(and(eq(documents.id, row.id), isNull(documents.originalDeletedAt)));
        result.counts.documents += 1;
      }
    });
  } else {
    result.skippedSteps.push({ step: "documents", reason: "NO_STORAGE" });
  }

  if (deps.cipher) {
    const cipher = deps.cipher;
    await step("anonymizedUsers", async () => {
      const targets = await db
        .select({ id: users.id })
        .from(users)
        .where(and(isNotNull(users.deletedAt), ne(users.loginId, sql`${ANONYMIZED_LOGIN_ID_PREFIX} || ${users.id}::text`)));
      for (const target of targets) {
        const phoneEnc = await cipher.encrypt("phone", "");
        await db
          .update(users)
          .set({ loginId: `${ANONYMIZED_LOGIN_ID_PREFIX}${target.id}`, name: ANONYMIZED_USER_NAME, phoneEnc, emailEnc: null })
          .where(and(eq(users.id, target.id), isNotNull(users.deletedAt)));
        result.counts.anonymizedUsers += 1;
      }
    });
  } else {
    result.skippedSteps.push({ step: "anonymizedUsers", reason: "NO_CIPHER" });
  }

  return result;
}
