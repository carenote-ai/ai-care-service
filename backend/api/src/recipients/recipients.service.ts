import { randomInt } from "node:crypto";
import type {
  AssignableStaffItem,
  AssignmentSelfRequiredDetails,
  RecipientAdminDetail,
  RecipientAssignment,
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  RecipientDetail,
  RecipientDetailView,
  RecipientListItem,
  RecipientListQuery,
  RecipientOfflineCacheItem,
  RecipientStaffDetail,
  RecipientUpdateRequest,
  Role,
} from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  decodeCursor,
  encodeCursor,
  notFound,
  validationFailed,
  type DetectionConfig,
  type FieldCipher,
  type FieldIssue,
} from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { notifyReassignedAssignees } from "@ai-care/shared/escalation";
import { kstAge } from "@ai-care/shared/incident";
import { createOutboxContext, type Outbox } from "@ai-care/shared/queue";
import { countOnlineDevices, evaluateActivation, loadActivationMissing, loadAlertReachability, loadAssignmentFacts, tryActivateRecipient } from "@ai-care/shared/recipients";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess, canAccessRecipient } from "../auth/assignment.js";
import { countFalseAutoCalls } from "../incidents/false-auto-calls.js";
import { listAbsences } from "../users/absence.service.js";
import { loadDeviceSummaries, loadOpenIncidents, loadVisitLogsToday } from "./dashboard.repository.js";
import { dashboardStateOf } from "./dashboard.rules.js";
import * as repo from "./recipients.repository.js";

// 대상자 등록·수정·조회와 담당자 배정 (명세 02 F-RCP-02·03, 이슈 #90).
// 역할 확인은 라우터가, 배정 확인(`assertRecipientAccess`)은 이 서비스가 합니다(규약 5-5).
// 응답 필드는 역할별 허용 목록으로 고릅니다. 상세 주소·전화번호·비상연락망·건강정보는 로그와 감사 로그 `detail`에 넣지 않습니다.
// 사회복지사의 등록·수정(이슈 #485, 명세 부록 B 352번 `[제안]`, 열람 범위는 보안 확인 전): 등록은 본인 기관에 하고 본인을 배정하며,
// 수정은 배정된 대상자만입니다. 상세 주소·비상연락망·생활환경·기저질환은 쓰기만 하고 응답은 `RecipientDetail`입니다.

export interface RecipientsDeps {
  db: NodePgDatabase<typeof schema>;
  config: DetectionConfig;
  /** `_enc` 컬럼 암호화(`createFieldCipher`). 로컬은 `FIELD_ENCRYPTION_LOCAL_KEY`의 키, 운영은 KMS */
  cipher: FieldCipher;
  /** 배정 변경 때 새 담당자에게 보내는 사건 알림을 커밋 직후 발행합니다(#103 할 일 8). 못 보낸 것은 재발송이 보냅니다. */
  outbox: Pick<Outbox, "publishNow">;
}

export interface RecipientActor {
  userId: string;
  role: Role;
}

type StaffOrAdmin = Extract<Role, "ADMIN" | "CARE_WORKER" | "SOCIAL_WORKER">;
const asScope = (actor: RecipientActor): repo.ListScope => ({ role: actor.role as StaffOrAdmin, userId: actor.userId });

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
/** 대상자 번호 `RC-` + 무작위 6자(헷갈리는 글자 제외). 겹치면 다시 만듭니다. */
function newRecipientCode(): string {
  return `RC-${Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")}`;
}

function pgErrorOf(err: unknown): { code?: string; constraint?: string } {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return { code: e.code ?? e.cause?.code, constraint: e.constraint ?? e.cause?.constraint };
}

const hhmm = (time: string): string => time.slice(0, 5);
const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

const CursorPayload = z.object({ code: z.string() });

/**
 * 사회복지사가 보내면 403 `AUTH_ROLE_FORBIDDEN`인 필드. `status`는 `INACTIVE`(운영 종료)만 사회복지사에게 열려 있어 따로 봅니다.
 * 보호자 공유 알림(`isGuardianAlertEnabled`)은 배정된 사회복지사도 켜고 끕니다(F-RCP-02 6번·F-RCP-04 3번, 부록 B 356번, 보안 확인 전, #958).
 */
const ADMIN_ONLY_UPDATE_FIELDS = ["agencyId", "isAddressCheckResolved"] as const;

type ListRow = Pick<
  repo.RecipientRow,
  "id" | "recipientCode" | "name" | "status" | "addressRegion" | "careGroup" | "agencyId" | "serviceStartDate" | "addressCheckRequiredAt"
>;

function listItemOf(row: ListRow, isAdmin: boolean): RecipientListItem {
  return {
    id: row.id,
    recipientCode: row.recipientCode,
    name: row.name,
    status: row.status,
    addressRegion: row.addressRegion,
    careGroup: row.careGroup,
    agencyId: row.agencyId,
    serviceStartDate: row.serviceStartDate,
    // 주소 확인 필요 표시는 관리자 화면(`AD-040`·`AD-041`)용입니다.
    addressCheckRequiredAt: isAdmin ? iso(row.addressCheckRequiredAt) : null,
  };
}

export function createRecipientsService(deps: RecipientsDeps) {
  const { db, config, cipher } = deps;
  const offlineThresholdSec = config.device.offline_threshold_sec;
  const audit = (store: Parameters<typeof createAuditStore>[0]) => createAuditLog({ store: createAuditStore(store) });

  /** 사회복지사의 등록·수정 응답과 `view=edit`(부록 B 352번). 상세 주소·비상연락망·생활환경·기저질환은 복호화하지 않습니다. */
  async function baseDetailOf(executor: repo.DbWriter, row: repo.RecipientRow): Promise<RecipientDetail> {
    return {
      ...listItemOf(row, true),
      birthDate: row.birthDate,
      gender: row.gender,
      benefitType: row.benefitType,
      isSpecializedSupport: row.isSpecializedSupport,
      phone: row.phoneEnc ? await cipher.decrypt("phone", row.phoneEnc) : null,
      sleepStart: hhmm(row.sleepStart),
      sleepEnd: hhmm(row.sleepEnd),
      collectionConsentedAt: iso(row.collectionConsentedAt),
      healthConsentedAt: iso(row.healthConsentedAt),
      liveVideoConsentedAt: iso(row.liveVideoConsentedAt),
      isGuardianAlertEnabled: row.isGuardianAlertEnabled,
      onlineDeviceCount: await countOnlineDevices(executor, row.id, offlineThresholdSec),
    };
  }

  async function detailOf(executor: repo.DbWriter, row: repo.RecipientRow): Promise<RecipientAdminDetail> {
    // 잘못된 자동 신고 수와 경고 여부(F-INC-04 6번, `AD-042` 기본 정보 탭, 부록 B 354번). 기준값은 설정에서만 읽습니다.
    const falseAutoCalls = await countFalseAutoCalls(executor, row.id, config);
    return {
      ...(await baseDetailOf(executor, row)),
      addressDetail: await cipher.decrypt("address", row.addressDetailEnc),
      emergencyContacts: JSON.parse(await cipher.decrypt("contact", row.emergencyContactsEnc)) as RecipientAdminDetail["emergencyContacts"],
      livingNotes: row.livingNotes,
      healthNotes: row.healthNotesEnc ? await cipher.decrypt("health", row.healthNotesEnc) : null,
      falseAutoCallCount: falseAutoCalls.count,
      isFalseAutoCallWarning: falseAutoCalls.isWarning,
    };
  }

  /** 담당자 상세는 허용 목록으로 하나씩 고릅니다(F-RCP-05 3번). 생년월일·수급여부·주소·건강정보는 싣지 않습니다. */
  async function staffDetailOf(row: repo.RecipientRow): Promise<RecipientStaffDetail> {
    const [assignees, deviceRows, openIncidents, visits] = await Promise.all([
      repo.listAssignmentRows(db, row.id),
      loadDeviceSummaries(db, [row.id], offlineThresholdSec),
      loadOpenIncidents(db, [row.id]),
      loadVisitLogsToday(db, [row.id]),
    ]);
    const device = deviceRows[0];
    const devices = { total: device?.total ?? 0, offline: device?.offline ?? 0, tooDark: device?.tooDark ?? 0 };
    return {
      id: row.id,
      recipientCode: row.recipientCode,
      name: row.name,
      age: kstAge(row.birthDate, new Date()),
      gender: row.gender,
      careGroup: row.careGroup,
      status: row.status,
      // 대시보드 카드와 같은 색이 되도록 오늘 안부확인 규칙 알림도 넣습니다(#161).
      level: dashboardStateOf({ openIncidents, devices, hasVisitFlag: visits.flagged.has(row.id) }).level,
      // 준비 중일 때만 못 채운 조건을 싣습니다(F-RCP-02 7번, 부록 B 356번). 운영 중·종료 대상자에는 칸이 없습니다.
      ...(row.status === "PREPARING" ? { activationMissing: await loadActivationMissing(db, row.id, offlineThresholdSec) } : {}),
      phone: row.phoneEnc ? await cipher.decrypt("phone", row.phoneEnc) : null,
      assignees: assignees.map((assignee) => ({
        userId: assignee.userId,
        name: assignee.name,
        role: assignee.role,
        alertPriority: assignee.alertPriority === 1 || assignee.alertPriority === 2 ? assignee.alertPriority : null,
      })),
    };
  }

  async function assignmentsOf(executor: repo.DbWriter, recipientId: string): Promise<RecipientAssignment[]> {
    const rows = await repo.listAssignmentRows(executor, recipientId);
    const reachable = await loadAlertReachability(
      executor,
      rows.map((row) => row.userId),
    );
    // 배정 탭의 부재 표시(F-RCP-06, #194): 진행 중이거나 예정인 부재의 기간만 싣습니다.
    const absences = await listAbsences(
      executor,
      rows.map((row) => row.userId),
    );
    return rows.map((row) => ({
      userId: row.userId,
      name: row.name,
      role: row.role,
      alertPriority: row.alertPriority === 1 || row.alertPriority === 2 ? row.alertPriority : null,
      isAlertReachable: reachable.get(row.userId) ?? false,
      absence: absences.get(row.userId) ?? null,
    }));
  }

  return {
    /** `GET /recipients` — 담당자는 배정된 대상자만, 관리자는 전체. 상세 주소 등은 읽지 않습니다. */
    async list(actor: RecipientActor, query: RecipientListQuery): Promise<{ items: RecipientListItem[]; nextCursor: string | null }> {
      const after = query.cursor ? decodeCursor(query.cursor, CursorPayload).code : undefined;
      const rows = await repo.listRecipients(db, { scope: asScope(actor), status: query.status, afterCode: after, limit: query.limit });
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        items: page.map((row) => listItemOf(row, actor.role === "ADMIN")),
        nextCursor: rows.length > query.limit && last ? encodeCursor({ code: last.recipientCode }) : null,
      };
    },

    /**
     * `GET /recipients?view=offline-cache` — 담당자 폰이 서버 없이 보려고 저장할 번호·이름·전화번호(F-OPS-07).
     * 1·2차로 배정된 대상자만 주고, 1·2차가 아니거나 담당자가 아니면(관리자 포함) 빈 목록입니다. 주소·건강정보는 읽지 않습니다.
     */
    async listOfflineCache(actor: RecipientActor, query: RecipientListQuery): Promise<{ items: RecipientOfflineCacheItem[]; nextCursor: string | null }> {
      if (actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER") {
        return { items: [], nextCursor: null };
      }
      const after = query.cursor ? decodeCursor(query.cursor, CursorPayload).code : undefined;
      const rows = await repo.listOfflineCacheRecipients(db, { userId: actor.userId, afterCode: after, limit: query.limit });
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      const items = await Promise.all(
        page.map(async (row) => ({
          id: row.id,
          recipientCode: row.recipientCode,
          name: row.name,
          phone: row.phoneEnc ? await cipher.decrypt("phone", row.phoneEnc) : null,
        })),
      );
      return { items, nextCursor: rows.length > query.limit && last ? encodeCursor({ code: last.recipientCode }) : null };
    },

    /**
     * `GET /recipients/{recipientId}` — 배정된 담당자는 상세(전화번호 포함), 관리자는 상세 주소·비상연락망 등을 더한 응답.
     * 관리자가 상세 주소를 볼 때마다 감사 로그를 남깁니다(S13). 감사 로그를 못 남기면 응답하지 않습니다.
     */
    async get(
      actor: RecipientActor,
      recipientId: string,
      traceId: string,
      view?: RecipientDetailView,
    ): Promise<RecipientStaffDetail | RecipientDetail | RecipientAdminDetail> {
      // `view=edit`는 배정된 사회복지사의 등록·수정 화면(`SW-051`)용입니다(부록 B 352번).
      if (view === "edit" && actor.role !== "SOCIAL_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      await assertRecipientAccess(db, actor, recipientId);
      const row = await repo.findRecipient(db, recipientId);
      if (!row) {
        throw notFound();
      }
      if (view === "edit") {
        return baseDetailOf(db, row);
      }
      if (actor.role !== "ADMIN") {
        return staffDetailOf(row);
      }
      const detail = await detailOf(db, row);
      await audit(db).record({
        action: "RECIPIENT_ADDRESS_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: recipientId,
        result: "SUCCESS",
        traceId,
      });
      return detail;
    },

    /**
     * `POST /recipients` (사회복지사, 관리자) — 등록하면 `PREPARING`. 상세 주소·전화번호·비상연락망·건강정보는 암호화해 저장합니다.
     * 사회복지사가 등록하면 `agencyId`는 쓰지 않고 본인 기관에 만들며, 같은 트랜잭션에서 본인을 배정합니다(1·2차 없음, 부록 B 352번).
     */
    async create(actor: RecipientActor, body: RecipientCreateRequest, traceId: string): Promise<RecipientAdminDetail | RecipientDetail> {
      const bySocialWorker = actor.role === "SOCIAL_WORKER";
      let agencyId: string;
      if (bySocialWorker) {
        const [self] = await repo.findUsersByIds(db, [actor.userId]);
        if (!self || self.deletedAt !== null || self.status !== "ACTIVE" || self.agencyId === null) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        // 보호자 공유 알림은 사회복지사도 켜서 등록할 수 있습니다(F-RCP-02 6번, 부록 B 356번, 보안 확인 전, #958).
        agencyId = self.agencyId;
      } else if (body.agencyId === undefined) {
        // 관리자는 소속 기관이 필수입니다(계약은 사회복지사를 위해 선택 항목으로 둠, 부록 B 352번).
        throw validationFailed([{ field: "agencyId", reason: "required" }]);
      } else if (!(await repo.agencyExists(db, body.agencyId))) {
        throw validationFailed([{ field: "agencyId", reason: "not_found" }]);
      } else {
        agencyId = body.agencyId;
      }
      const encrypted = {
        addressDetailEnc: await cipher.encrypt("address", body.addressDetail),
        phoneEnc: body.phone ? await cipher.encrypt("phone", body.phone) : null,
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify(body.emergencyContacts)),
        healthNotesEnc: body.healthNotes ? await cipher.encrypt("health", body.healthNotes) : null,
      };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          return await db.transaction(async (tx) => {
            const row = await repo.insertRecipient(tx, {
              recipientCode: newRecipientCode(),
              name: body.name,
              birthDate: body.birthDate,
              gender: body.gender,
              addressRegion: body.addressRegion,
              ...encrypted,
              agencyId,
              careGroup: body.careGroup,
              benefitType: body.benefitType,
              isSpecializedSupport: body.isSpecializedSupport,
              serviceStartDate: body.serviceStartDate,
              livingNotes: body.livingNotes ?? null,
              sleepStart: body.sleepStart,
              sleepEnd: body.sleepEnd,
              collectionConsentedAt: body.collectionConsentedAt ? new Date(body.collectionConsentedAt) : null,
              healthConsentedAt: body.healthConsentedAt ? new Date(body.healthConsentedAt) : null,
              liveVideoConsentedAt: body.liveVideoConsentedAt ? new Date(body.liveVideoConsentedAt) : null,
              isGuardianAlertEnabled: body.isGuardianAlertEnabled,
              status: "PREPARING",
            });
            if (bySocialWorker) {
              await repo.replaceAssignmentRows(tx, row.id, [{ userId: actor.userId, alertPriority: null }]);
            }
            await audit(tx).record({
              action: "RECIPIENT_CREATED",
              actor: { type: "USER", id: actor.userId },
              targetId: row.id,
              result: "SUCCESS",
              detail: { status: "PREPARING", ...(bySocialWorker ? { assignedCreator: true } : {}) },
              traceId,
            });
            return bySocialWorker ? baseDetailOf(tx, row) : detailOf(tx, row);
          });
        } catch (err) {
          const { code, constraint } = pgErrorOf(err);
          if (code === "23505" && constraint === "recipients_recipient_code_key") {
            continue; // 대상자 번호가 겹침. 다시 만듭니다.
          }
          throw err;
        }
      }
      throw new Error("대상자 번호를 만들지 못했습니다");
    },

    /**
     * `PATCH /recipients/{recipientId}` (관리자, 배정된 사회복지사) — 보낸 필드만 고칩니다.
     * 사회복지사는 배정된 대상자만 고치고(404 `RESOURCE_NOT_FOUND`), 관리자 전용 필드나 `INACTIVE`가 아닌 `status`를 보내면 아무것도 바꾸지 않고 403 `AUTH_ROLE_FORBIDDEN`입니다.
     * 운영 종료의 진행 중 사건 검사는 관리자와 같습니다(#958).
     * 사회복지사의 응답은 `RecipientDetail`입니다(부록 B 352번).
     * `ACTIVE`로 바꾸려면 조건이 모두 맞아야 하고(409 `RECIPIENT_ACTIVATION_NOT_READY`), `INACTIVE`로 바꾸려면 진행 중인 사건이 없어야 합니다
     * (409 `RECIPIENT_HAS_ACTIVE_INCIDENT`, 응답에 켜져 있는 감지 폰 수). 행을 잠그고 한 트랜잭션에서 검사합니다.
     * 동의 철회 처리(수집 동의 철회 → `INACTIVE`·기기 토큰 폐기, 영상 송출 정지)는 이 PR에 없어, 이미 운영을 시작한 대상자의 수집 동의를 비우는 요청은 거절합니다.
     */
    async update(actor: RecipientActor, recipientId: string, body: RecipientUpdateRequest, traceId: string): Promise<RecipientAdminDetail | RecipientDetail> {
      const bySocialWorker = actor.role === "SOCIAL_WORKER";
      if (bySocialWorker) {
        await assertRecipientAccess(db, actor, recipientId);
        // 상태는 운영 종료(`INACTIVE`)로만 바꿉니다. `ACTIVE`면 아무것도 바꾸지 않고 403입니다(F-RCP-02 6번). `PREPARING`은 계약 `RecipientStatusChange`가 먼저 400으로 거릅니다.
        if (ADMIN_ONLY_UPDATE_FIELDS.some((field) => body[field] !== undefined) || (body.status !== undefined && body.status !== "INACTIVE")) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
      } else if (actor.role !== "ADMIN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      if (body.agencyId !== undefined && !(await repo.agencyExists(db, body.agencyId))) {
        throw validationFailed([{ field: "agencyId", reason: "not_found" }]);
      }
      let pendingIds: readonly string[] = [];
      const result = await db.transaction(async (tx) => {
        const current = await repo.findRecipient(tx, recipientId, { forUpdate: true });
        if (!current) {
          throw notFound();
        }
        const issues: FieldIssue[] = [];
        if (body.collectionConsentedAt === null && current.collectionConsentedAt !== null && current.status !== "PREPARING") {
          issues.push({ field: "collectionConsentedAt", reason: "withdrawal_not_supported" });
        }
        if (body.healthConsentedAt === null && current.healthConsentedAt !== null && current.status !== "PREPARING") {
          issues.push({ field: "healthConsentedAt", reason: "withdrawal_not_supported" });
        }
        if (issues.length > 0) {
          throw validationFailed(issues);
        }

        const set: Partial<repo.RecipientInsert> = {};
        const changed: string[] = [];
        const put = <K extends keyof repo.RecipientInsert>(name: string, key: K, value: repo.RecipientInsert[K] | undefined) => {
          if (value !== undefined) {
            set[key] = value;
            changed.push(name);
          }
        };
        const date = (value: string | null | undefined) => (value === undefined ? undefined : value === null ? null : new Date(value));
        put("name", "name", body.name);
        put("birthDate", "birthDate", body.birthDate);
        put("gender", "gender", body.gender);
        put("addressRegion", "addressRegion", body.addressRegion);
        if (body.addressDetail !== undefined) {
          put("addressDetail", "addressDetailEnc", await cipher.encrypt("address", body.addressDetail));
        }
        if (body.phone !== undefined) {
          put("phone", "phoneEnc", body.phone === null ? null : await cipher.encrypt("phone", body.phone));
        }
        put("agencyId", "agencyId", body.agencyId);
        put("careGroup", "careGroup", body.careGroup);
        put("benefitType", "benefitType", body.benefitType);
        put("isSpecializedSupport", "isSpecializedSupport", body.isSpecializedSupport);
        put("serviceStartDate", "serviceStartDate", body.serviceStartDate);
        if (body.emergencyContacts !== undefined) {
          put("emergencyContacts", "emergencyContactsEnc", await cipher.encrypt("contact", JSON.stringify(body.emergencyContacts)));
        }
        put("livingNotes", "livingNotes", body.livingNotes);
        if (body.healthNotes !== undefined) {
          put("healthNotes", "healthNotesEnc", body.healthNotes === null ? null : await cipher.encrypt("health", body.healthNotes));
        }
        put("sleepStart", "sleepStart", body.sleepStart);
        put("sleepEnd", "sleepEnd", body.sleepEnd);
        put("collectionConsentedAt", "collectionConsentedAt", date(body.collectionConsentedAt));
        put("healthConsentedAt", "healthConsentedAt", date(body.healthConsentedAt));
        put("liveVideoConsentedAt", "liveVideoConsentedAt", date(body.liveVideoConsentedAt));
        put("isGuardianAlertEnabled", "isGuardianAlertEnabled", body.isGuardianAlertEnabled);
        // 주소를 고친 요청도 "주소 확인 필요" 표시를 함께 지웁니다(부록 B 111·135번). 값을 채우는 것은 안부확인 저장(#114)입니다.
        if (body.isAddressCheckResolved === true || body.addressDetail !== undefined || body.addressRegion !== undefined) {
          set.addressCheckRequiredAt = null;
        }

        const targetStatus = body.status !== undefined && body.status !== current.status ? body.status : undefined;
        if (targetStatus === "ACTIVE") {
          const merged = {
            collectionConsentedAt: set.collectionConsentedAt === undefined ? current.collectionConsentedAt : (set.collectionConsentedAt ?? null),
            healthConsentedAt: set.healthConsentedAt === undefined ? current.healthConsentedAt : (set.healthConsentedAt ?? null),
          };
          const missing = evaluateActivation({
            assignments: await loadAssignmentFacts(tx, recipientId),
            ...merged,
            onlineDeviceCount: await countOnlineDevices(tx, recipientId, offlineThresholdSec),
          });
          if (missing.length > 0) {
            throw appErrorOf("RECIPIENT_ACTIVATION_NOT_READY", { missing });
          }
        }
        if (targetStatus !== undefined) {
          set.status = targetStatus;
        }

        const row = Object.keys(set).length === 0 ? current : await repo.updateRecipient(tx, recipientId, set, { requireNoActiveIncident: targetStatus === "INACTIVE" });
        if (!row) {
          // 진행 중인 사건이 있어 운영 종료가 거절됨. 화면이 경고할 수 있게 켜져 있는 감지 폰 수를 싣습니다.
          throw appErrorOf("RECIPIENT_HAS_ACTIVE_INCIDENT", { onlineDeviceCount: await countOnlineDevices(tx, recipientId, offlineThresholdSec) });
        }
        if (changed.length > 0 || targetStatus !== undefined) {
          await audit(tx).record({
            action: "RECIPIENT_UPDATED",
            actor: { type: "USER", id: actor.userId },
            targetId: recipientId,
            result: "SUCCESS",
            detail: { changedCount: changed.length, ...(targetStatus ? { statusFrom: current.status, statusTo: targetStatus } : {}) },
            traceId,
          });
        }
        // 동의일을 저장했으면 운영 조건을 다시 검사합니다(F-RCP-02 7번). 방금 `ACTIVE`로 바뀐 요청이면 `PREPARING`이 아니라 아무것도 하지 않습니다.
        let latest = row;
        if (body.collectionConsentedAt || body.healthConsentedAt) {
          const ctx = createOutboxContext(tx);
          const activated = await tryActivateRecipient(ctx, { recipientId, offlineThresholdSec, trigger: "CONSENT_SAVED", traceId });
          pendingIds = ctx.pendingIds;
          if (activated) {
            latest = (await repo.findRecipient(tx, recipientId)) ?? row;
          }
        }
        return bySocialWorker ? baseDetailOf(tx, latest) : detailOf(tx, latest);
      });
      await deps.outbox.publishNow(pendingIds);
      return result;
    },

    /** `GET /recipients/{recipientId}/assignments` — 관리자와 그 대상자에 배정된 담당자. 담당자마다 "수신 가능" 여부를 싣습니다. */
    async getAssignments(actor: RecipientActor, recipientId: string): Promise<RecipientAssignment[]> {
      await assertRecipientAccess(db, actor, recipientId);
      if (!(await repo.findRecipient(db, recipientId))) {
        throw notFound();
      }
      return assignmentsOf(db, recipientId);
    },

    /**
     * `GET /recipients/{recipientId}/assignable-staff` (관리자, 배정된 사회복지사) — 배정 후보(F-RCP-03 1번, 부록 B 356번 `[제안]`, 보안 확인 전).
     * 그 대상자 기관의 `ACTIVE` 생활지원사·사회복지사이고 항목은 `userId`, `name`, `role`, `isAlertReachable`뿐입니다(전화번호·이메일 없음).
     * 배정되지 않은 사회복지사는 404 `RESOURCE_NOT_FOUND`, 그 밖의 역할은 라우터가 403 `AUTH_ROLE_FORBIDDEN`으로 막습니다.
     */
    async listAssignableStaff(actor: RecipientActor, recipientId: string): Promise<AssignableStaffItem[]> {
      if (actor.role !== "ADMIN" && actor.role !== "SOCIAL_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      await assertRecipientAccess(db, actor, recipientId);
      const recipient = await repo.findRecipient(db, recipientId);
      if (!recipient) {
        throw notFound();
      }
      const rows = await repo.listAssignableStaff(db, recipient.agencyId);
      const reachable = await loadAlertReachability(
        db,
        rows.map((row) => row.userId),
      );
      return rows.map((row) => ({ userId: row.userId, name: row.name, role: row.role, isAlertReachable: reachable.get(row.userId) ?? false }));
    },

    /**
     * `PUT /recipients/{recipientId}/assignments` (관리자, 배정된 사회복지사) — 전체 교체. 한 트랜잭션에서 대상자 행을 잠그고 검사한 뒤 바꿉니다.
     * 같은 사람이 겹치거나(1차·2차가 같은 사람 포함) 같은 순서가 둘이면 409 `ASSIGNMENT_CONFLICT`.
     * 1차·2차 각 1명, 사회복지사 1명 이상, 같은 기관의 `ACTIVE` 생활지원사·사회복지사가 아니면 400 `VALIDATION_FAILED`.
     * 진행 중인 사건이 있어도 바꿀 수 있고, 이전 담당자의 접근은 배정을 지우는 순간 끊깁니다(접근 확인이 이 표를 읽음).
     * 1·2차가 바뀌면 같은 트랜잭션에서 진행 중인 사건을 새 담당자에게 긴급 알림으로 보냅니다(#103 할 일 8, `notifyReassignedAssignees`).
     * 타이머는 다시 잡지 않고, 예약된 다음 알림은 넘어갈 때의 배정을 읽어 새 담당자에게 갑니다. 이전 담당자 앞으로 남은 단계 알림은 워커가 버립니다.
     * 사회복지사(부록 B 356번 `[제안]`, 보안 확인 전)는 배정된 대상자만 바꾸고(404 `RESOURCE_NOT_FOUND`, 대상자 행을 잠근 뒤 다시 확인),
     * 자신을 빼면 400 `VALIDATION_FAILED`(`details: { assignments: "self_required" }`)입니다. 빼면 그 대상자를 다시 볼 수 없기 때문입니다.
     */
    async replaceAssignments(actor: RecipientActor, recipientId: string, body: RecipientAssignmentsReplaceRequest, traceId: string): Promise<RecipientAssignment[]> {
      const bySocialWorker = actor.role === "SOCIAL_WORKER";
      if (bySocialWorker) {
        await assertRecipientAccess(db, actor, recipientId);
      } else if (actor.role !== "ADMIN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const requested = body.assignments;
      const userIds = requested.map((item) => item.userId);
      const primaryCount = requested.filter((item) => item.alertPriority === 1).length;
      const secondaryCount = requested.filter((item) => item.alertPriority === 2).length;
      if (new Set(userIds).size !== userIds.length || primaryCount > 1 || secondaryCount > 1) {
        throw appErrorOf("ASSIGNMENT_CONFLICT");
      }
      let pendingIds: readonly string[] = [];
      const result = await db.transaction(async (tx) => {
        const recipient = await repo.findRecipient(tx, recipientId, { forUpdate: true });
        if (!recipient) {
          throw notFound();
        }
        if (bySocialWorker) {
          // 행을 잠근 뒤 배정을 다시 확인합니다. 앞의 확인과 이 사이에 다른 요청이 이 사회복지사를 뺐을 수 있습니다.
          if (!(await canAccessRecipient(tx, actor, recipientId))) {
            throw notFound();
          }
          if (!userIds.includes(actor.userId)) {
            const details: AssignmentSelfRequiredDetails = { assignments: "self_required" };
            throw appErrorOf("VALIDATION_FAILED", details);
          }
        }
        // 검사한 뒤 저장하기 전에 계정이 정지되면 정지된 계정이 1·2차로 남으므로, 계정 행을 잠그고 읽습니다(#1143).
        const candidates = new Map((await repo.findUsersByIds(tx, userIds, { forShare: true })).map((user) => [user.id, user]));
        const issues: FieldIssue[] = [];
        requested.forEach((item, index) => {
          const user = candidates.get(item.userId);
          const assignable = user && user.deletedAt === null && user.status === "ACTIVE" && (user.role === "CARE_WORKER" || user.role === "SOCIAL_WORKER");
          if (!assignable) {
            issues.push({ field: `assignments[${index}].userId`, reason: "user_not_assignable" });
          } else if (user.agencyId !== recipient.agencyId) {
            issues.push({ field: `assignments[${index}].userId`, reason: "agency_mismatch" });
          }
        });
        if (primaryCount === 0) {
          issues.push({ field: "assignments", reason: "primary_required" });
        }
        if (secondaryCount === 0) {
          issues.push({ field: "assignments", reason: "secondary_required" });
        }
        if (!requested.some((item) => candidates.get(item.userId)?.role === "SOCIAL_WORKER")) {
          issues.push({ field: "assignments", reason: "social_worker_required" });
        }
        if (issues.length > 0) {
          throw validationFailed(issues);
        }

        const before = new Map((await repo.listAssignmentRows(tx, recipientId)).map((row) => [row.userId, row.alertPriority]));
        await repo.replaceAssignmentRows(tx, recipientId, requested);
        const after = new Map(requested.map((item) => [item.userId, item.alertPriority]));
        const addedCount = [...after.keys()].filter((id) => !before.has(id)).length;
        const removedCount = [...before.keys()].filter((id) => !after.has(id)).length;
        const priorityChangedCount = [...after].filter(([id, priority]) => before.has(id) && before.get(id) !== priority).length;
        // 바뀐 1·2차: 새 배정에서 그 순서의 사람이 이전과 다르면 새 담당자입니다.
        const holderOf = (map: Map<string, number | null>, priority: 1 | 2) => [...map].find(([, p]) => p === priority)?.[0];
        const newAssignees: Partial<Record<1 | 2, string>> = {};
        for (const priority of [1, 2] as const) {
          const holder = holderOf(after, priority);
          if (holder && holder !== holderOf(before, priority)) {
            newAssignees[priority] = holder;
          }
        }
        const ctx = createOutboxContext(tx);
        await notifyReassignedAssignees(ctx, { recipientId, change: { newAssignees } });
        if (addedCount + removedCount + priorityChangedCount > 0) {
          await audit(tx).record({
            action: "ASSIGNMENT_CHANGED",
            actor: { type: "USER", id: actor.userId },
            targetId: recipientId,
            result: "SUCCESS",
            detail: {
              assignmentCount: requested.length,
              addedCount,
              removedCount,
              priorityChangedCount,
              primaryUserId: requested.find((item) => item.alertPriority === 1)?.userId,
              secondaryUserId: requested.find((item) => item.alertPriority === 2)?.userId,
            },
            traceId,
          });
        }
        // 배정을 저장했으면 운영 조건을 다시 검사합니다(F-RCP-02 7번).
        await tryActivateRecipient(ctx, { recipientId, offlineThresholdSec, trigger: "ASSIGNMENT_SAVED", traceId });
        pendingIds = ctx.pendingIds;
        return assignmentsOf(tx, recipientId);
      });
      await deps.outbox.publishNow(pendingIds);
      return result;
    },
  };
}

export type RecipientsService = ReturnType<typeof createRecipientsService>;
