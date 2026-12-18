import { IncidentReportSupplement, ReportGeneratePayload } from "@ai-care/contracts";
import { and, asc, eq } from "drizzle-orm";
import type { DetectionConfig } from "../config/index.js";
import * as schema from "../db/schema/index.js";
import { buildAliases, createPersonalInfoMasker, type PersonalInfoMasker } from "../documents/pseudonymize.js";
import { loadRelatedNames } from "../documents/related-names.js";
import { needsIncidentReport } from "../escalation/incident-closed.js";
import { loadIncidentTimeline } from "../incident/timeline.js";
import type { MessageHandler } from "../queue/consumer.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createOutboxContext, type DbExecutor } from "../queue/outbox.js";
import { AI_FAILED_TEXT } from "./anomalies.js";
import type { DailyReportDeps } from "./daily-handler.js";
import { GUARDIAN_FALLBACK_TEXT } from "./fallback-text.js";
import { buildIncidentReportContent, buildIncidentResult, incidentHandlingOf, timelineText, type IncidentReportSource, type IncidentReportTexts } from "./incident-content.js";
import { readIncidentResultSource } from "./incident-result.js";
import { INCIDENT_HANDLING_LABEL, REPORT_INCIDENT_TYPE_LABEL } from "./incident-handling.js";
import { INCIDENT_REPORT_PROMPT_VERSION, generateIncidentGuardianText, generateIncidentText } from "./incident-prompt.js";
import { findAssignedSocialWorkers } from "./notify.js";

// `REPORT_GENERATE`(사건) 처리 (명세 04 F-RPT-03, 이슈 #159).
// 순서: 사건을 다시 읽어 보고서를 만들 사건인지 확인(`DISMISSED`·누움 확인 요청·"새 사건으로 이어짐"은 만들지 않음) → `GENERATING` 행(사건마다 하나) →
// 코드로 구성 1~7을 채우고 LLM으로 상황 서술·향후계획·보호자용 문장 → `PENDING_REVIEW`와 배정 사회복지사의 `REPORT_PENDING`.
// LLM이 끝내 실패하면 `ai_status='FAILED'`와 `AI_GENERATION_FAILED`로 코드가 채운 부분만 둡니다.

const { agencies, devices, emergencyCalls, incidentActions, incidentDevices, incidents, recipients, reportRevisions, reports, users } = schema;

export type IncidentReportOutcome =
  | { kind: "SKIP"; reason: "NOT_INCIDENT" | "NO_INCIDENT" | "NOT_REPORTABLE" | "EXISTS" }
  | {
      kind: "GENERATED";
      reportId: string;
      recipientId: string;
      incidentId: string;
      revision: number;
      content: ReturnType<typeof buildIncidentReportContent>;
      aiStatus: "OK" | "FAILED";
      modelName: string | null;
      generationMs: number;
    };

export interface IncidentReportDeps extends DailyReportDeps {
  /** `fall.*` (감지 근거의 기준값) */
  fall: DetectionConfig["fall"];
}

export function createIncidentReportHandler(deps: IncidentReportDeps): MessageHandler<IncidentReportOutcome, void> {
  const { db, llm, logger, generateRetryCount } = deps;

  async function execute(message: Parameters<MessageHandler<IncidentReportOutcome>["execute"]>[0]): Promise<IncidentReportOutcome> {
    const payload = ReportGeneratePayload.safeParse(message.payload);
    if (!payload.success || payload.data.reportType !== "INCIDENT") {
      return { kind: "SKIP", reason: "NOT_INCIDENT" };
    }
    const { incidentId, revision } = payload.data;
    const [found] = await db
      .select({ incident: incidents, recipient: recipients, agency: { sido: agencies.sido, sigungu: agencies.sigungu, name: agencies.name } })
      .from(incidents)
      .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
      .innerJoin(agencies, eq(agencies.id, recipients.agencyId))
      .where(eq(incidents.id, incidentId))
      .limit(1);
    if (!found) {
      return { kind: "SKIP", reason: "NO_INCIDENT" };
    }
    const { incident, recipient, agency } = found;
    // 큐에 넣은 뒤 다시 열렸거나 오탐으로 바뀌었을 수 있어 만드는 쪽에서도 확인합니다.
    if (!needsIncidentReport(incident)) {
      logger.info("보고서를 만들지 않는 사건", { traceId: message.traceId, incidentId });
      return { kind: "SKIP", reason: "NOT_REPORTABLE" };
    }

    const inserted = await db
      .insert(reports)
      .values({ type: "INCIDENT", recipientId: incident.recipientId, incidentId, status: "GENERATING", revision, isTest: incident.isTest || recipient.recipientCode.startsWith("TEST-") })
      .onConflictDoNothing({ target: reports.incidentId })
      .returning({ id: reports.id });
    let reportId = inserted[0]?.id;
    let storedSupplement: unknown = null;
    if (!reportId) {
      const [existing] = await db
        .select({ id: reports.id, status: reports.status, content: reports.content, supplement: reports.supplement })
        .from(reports)
        .where(eq(reports.incidentId, incidentId))
        .limit(1);
      // 이전 처리가 도중에 끊겨 `GENERATING`으로 남은 행만 이어받습니다.
      if (!existing || existing.status !== "GENERATING" || existing.content !== null) {
        return { kind: "SKIP", reason: "EXISTS" };
      }
      reportId = existing.id;
      storedSupplement = existing.supplement;
    }
    // 반려 뒤 보완(#178)에서 조치한 담당자가 쓴 입력 칸. 모양이 맞지 않으면 쓰지 않습니다(글은 로그에 남기지 않음).
    const parsedSupplement = storedSupplement === null ? null : IncidentReportSupplement.safeParse(storedSupplement);
    if (parsedSupplement && !parsedSupplement.success) logger.warn("보완 입력 칸의 모양이 맞지 않아 쓰지 않음", { traceId: message.traceId, reportId });

    const actions = await db
      .select({ actedAt: incidentActions.actedAt, actionType: incidentActions.actionType, closeMethod: incidentActions.closeMethod, memo: incidentActions.memo, actorName: users.name })
      .from(incidentActions)
      .innerJoin(users, eq(users.id, incidentActions.userId))
      .where(eq(incidentActions.incidentId, incidentId))
      .orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
    const cameras = await db
      .select({ label: devices.label, detectedAt: incidentDevices.detectedAt })
      .from(incidentDevices)
      .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
      .where(eq(incidentDevices.incidentId, incidentId))
      .orderBy(asc(incidentDevices.detectedAt), asc(incidentDevices.createdAt));
    const [call] = await db.select({ trigger: emergencyCalls.trigger }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId)).limit(1);
    const result = await readIncidentResultSource(db, incidentId);
    const source: IncidentReportSource = {
      agency,
      recipient,
      incident: { ...incident, ...result!, isTest: incident.isTest || recipient.recipientCode.startsWith("TEST-"), isEscalated: incident.escalatedAt !== null },
      timeline: await loadIncidentTimeline(db, incident),
      actions,
      emergencyTrigger: call?.trigger ?? null,
      devices: cameras,
      fall: deps.fall,
      supplement: parsedSupplement?.success ? parsedSupplement.data : null,
    };

    const names = await loadRelatedNames(db, incident.recipientId);
    const aliases = buildAliases({ recipientName: recipient.name, careWorkerNames: actions.map((action) => action.actorName), ...names });
    const masker = createPersonalInfoMasker(aliases, recipient);

    const started = Date.now();
    const generated = await generateTexts(source, masker, message.traceId);
    // 사람이 쓴 글은 본문에도 주소·전화번호를 빼고 넣습니다(이름은 되돌림).
    const content = buildIncidentReportContent(source, generated.texts, (text) => masker.restoreNamesOnly(masker.mask(text)), GUARDIAN_FALLBACK_TEXT);
    return {
      kind: "GENERATED",
      reportId,
      recipientId: incident.recipientId,
      incidentId,
      revision,
      content,
      aiStatus: generated.texts.original ? "OK" : "FAILED",
      modelName: generated.model ?? llm?.modelName ?? null,
      generationMs: Date.now() - started,
    };
  }

  async function generateTexts(source: IncidentReportSource, masker: PersonalInfoMasker, traceId: string): Promise<{ texts: IncidentReportTexts; model: string | null }> {
    const texts: IncidentReportTexts = { original: null, guardian: null };
    if (!llm) {
      return { texts, model: null };
    }
    const handling = incidentHandlingOf(source);
    const handlingText = handling ? INCIDENT_HANDLING_LABEL[handling] : null;
    const typeText = REPORT_INCIDENT_TYPE_LABEL[source.incident.type];
    // 원본용: 글(카메라 위치 이름, 조치 메모)은 가명 처리합니다. 대상자 인적사항 칸은 넣지 않습니다.
    const input = {
      type: typeText,
      handling: handlingText,
      place: source.devices[0] ? masker.mask(source.devices[0].label) : null,
      timeline: source.timeline.map((entry) => masker.mask(timelineText(entry))),
      memos: source.actions.flatMap((action) => (action.memo ? [masker.mask(action.memo)] : [])),
    };
    if (masker.hasNameLeft(JSON.stringify(input))) {
      logger.error("이름을 바꾼 뒤에도 이름이 남아 LLM에 보내지 않음", { traceId });
      return { texts, model: null };
    }
    const original = await generateIncidentText(llm, input, generateRetryCount);
    if (!original.ok) {
      logger.warn("사건 보고서 문장 생성 실패", { traceId, reason: original.reason });
      // 모델이 응답하지 않으면 같은 시간을 또 기다리지 않습니다.
      if (original.reason === "LLM_ERROR") {
        return { texts, model: original.model };
      }
    } else {
      const { what, how, plan } = original.output;
      texts.original = { what: masker.restoreNamesOnly(what), how: masker.restoreNamesOnly(how), plan: masker.restoreNamesOnly(plan) };
    }
    // 보호자용은 허용 목록의 값만 넣습니다(장소 이름·메모·타임라인·점수는 넣지 않음).
    const guardian = await generateIncidentGuardianText(llm, { type: typeText, handling: handlingText }, generateRetryCount);
    if (guardian.ok) {
      texts.guardian = guardian.output;
    } else {
      logger.warn("보호자용 문장 생성 실패, 고정 문구를 씀", { traceId, reason: guardian.reason });
    }
    return { texts, model: original.model };
  }

  async function commit(tx: DbExecutor, message: { traceId: string }, outcome: IncidentReportOutcome): Promise<void> {
    if (outcome.kind !== "GENERATED") {
      return;
    }
    // 만드는 동안 결과 분류가 저장됐을 수 있어 사건을 잠그고 다시 읽습니다(분류 저장과 같은 잠금 순서: 사건 → 보고서).
    await tx.select({ id: incidents.id }).from(incidents).where(eq(incidents.id, outcome.incidentId)).for("share");
    const result = await readIncidentResultSource(tx, outcome.incidentId);
    const content = result ? { ...outcome.content, result: buildIncidentResult({ ...result, isTest: result.isTest || outcome.content.result.testMark === "테스트 사건" }) } : outcome.content;
    const failed = outcome.aiStatus === "FAILED";
    const updated = await tx
      .update(reports)
      .set({
        status: "PENDING_REVIEW",
        content,
        aiStatus: outcome.aiStatus,
        modelName: outcome.modelName,
        promptVersion: INCIDENT_REPORT_PROMPT_VERSION,
        generationMs: outcome.generationMs,
        hasAnomaly: failed,
        anomalyReasons: failed ? [{ code: "AI_GENERATION_FAILED", text: AI_FAILED_TEXT }] : [],
      })
      .where(and(eq(reports.id, outcome.reportId), eq(reports.status, "GENERATING")))
      .returning({ id: reports.id });
    if (updated.length === 0) {
      return;
    }
    await tx.insert(reportRevisions).values({ reportId: outcome.reportId, revision: outcome.revision, content, aiDraft: failed ? null : content, reason: "GENERATED", createdBy: null });
    const ctx = createOutboxContext(tx);
    for (const userId of await findAssignedSocialWorkers(tx, outcome.recipientId)) {
      await requestGeneralNotification(ctx, { userId, type: "REPORT_PENDING", reference: { kind: "report", id: outcome.reportId }, traceId: message.traceId });
    }
    logger.info("사건 보고서 생성", { traceId: message.traceId, reportId: outcome.reportId, incidentId: outcome.incidentId, aiStatus: outcome.aiStatus });
  }

  return { execute, commit };
}
