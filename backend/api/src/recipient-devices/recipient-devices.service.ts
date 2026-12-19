import type {
  RecipientDeviceListItem,
  RecipientDeviceListQuery,
  RecipientDeviceMeResponse,
  RecipientDeviceRegistrationRequest,
  RecipientDeviceRegistrationResponse,
  RecipientDeviceRevocationResponse,
  RecipientRegistrationCodeCreateResponse,
  Role,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, notFound, type DetectionConfig, type Logger } from "@ai-care/shared";
import { helpCancelRemainingSec } from "@ai-care/shared/escalation";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { randomUUID } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import { generateDeviceRegistrationCode, hashDeviceRegistrationCode } from "../devices/registration-code.js";
import type { RecipientPhone } from "../help-requests/help-requests.service.js";
import { resultOf } from "../incidents/emergency-calls.service.js";
import { signRecipientDeviceToken } from "./recipient-device-token.js";
import { consumeRecipientRegistrationCode, verifyRecipientRegistrationCode } from "./registration-code.js";
import * as repo from "./recipient-devices.repository.js";

// 대상자 폰 등록 코드(QR) 발급, 등록 교환, 내 상태, 등록 현황, 연결 끊기 (명세 02 F-AUTH-11, 06장 2-1, 이슈 #169).
// - 발급·현황·연결 끊기는 관리자와 그 대상자에게 배정된 생활지원사입니다(12/18 사용자 결정, 부록 B 356번, 보안 확인 전, #958).
//   라우터가 역할을, 이 서비스가 역할과 배정을 다시 확인합니다(화면에서 버튼만 숨기지 않음).
// - 등록 코드 원문은 발급 응답에만 싣고 DB에는 해시만 둡니다. 대상자 폰 토큰은 저장하지 않고 `token_id`만 둡니다.
// - 로그·감사 로그에는 코드, 해시, 토큰, FCM 토큰을 넣지 않습니다.
// 보안 확인 전(회의1202 확인 7, 28번): 등록 코드, 다시 로그인하지 않는 기간, 연결 끊는 방법은 확정이 아닙니다.

export interface RecipientDevicesDeps {
  db: NodePgDatabase<typeof schema>;
  /** 대상자 폰 토큰을 서명하는 키(`AUTH_JWT_SECRET`) */
  jwtSecret: string;
  config: DetectionConfig;
  logger: Logger;
}

export interface RecipientDevicesActor {
  userId: string;
  role: Role;
}

const CursorPayload = z.object({
  registeredAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/),
  id: z.uuid(),
});

export function createRecipientDevicesService(deps: RecipientDevicesDeps) {
  const { db, config, logger } = deps;
  const ttlMin = config.auth.device_code_ttl_min;
  const audit = (store: Parameters<typeof createAuditStore>[0]) => createAuditLog({ store: createAuditStore(store) });

  /**
   * 관리자, 또는 그 대상자에게 배정된 생활지원사(F-AUTH-11 1번). 사회복지사·보호자는 403 `AUTH_ROLE_FORBIDDEN`,
   * 배정되지 않은 생활지원사는 403 `RECIPIENT_NOT_ASSIGNED`입니다. 대상자를 알 수 없으면(`null`, 없는 폰) 생활지원사에게는 배정 안 됨과 같게 답합니다.
   */
  async function assertPhoneManager(actor: RecipientDevicesActor, recipientId: string | null): Promise<void> {
    if (actor.role === "ADMIN") {
      return;
    }
    if (actor.role !== "CARE_WORKER") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    if (recipientId === null) {
      throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
    }
    await assertRecipientAccess(db, actor, recipientId);
  }

  const itemOf = (row: repo.RecipientDeviceRow): RecipientDeviceListItem => ({
    id: row.id,
    recipientId: row.recipientId,
    status: row.revokedAt === null ? "ACTIVE" : "REVOKED",
    registeredAt: row.registeredAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    appVersion: row.appVersion,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  });

  return {
    /**
     * `POST /recipients/{recipientId}/recipient-registration-codes` (관리자, 배정된 생활지원사) — 1회용 등록 코드.
     * `auth.device_code_ttl_min` 뒤(DB 시각)에 만료됩니다. 같은 사람이 같은 대상자에게 낸 대기 중 코드는 같은 트랜잭션에서 만료시킵니다.
     */
    async issueCode(actor: RecipientDevicesActor, recipientId: string, traceId: string): Promise<RecipientRegistrationCodeCreateResponse> {
      await assertPhoneManager(actor, recipientId);
      if (!(await repo.recipientExists(db, recipientId))) {
        throw notFound();
      }
      const code = generateDeviceRegistrationCode();
      const row = await db.transaction(async (tx) => {
        await repo.expirePendingCodes(tx, { recipientId, createdBy: actor.userId });
        return repo.insertCode(tx, { recipientId, codeHash: hashDeviceRegistrationCode(code), createdBy: actor.userId, ttlMin });
      });
      logger.info("대상자 폰 등록 코드를 발급함", { traceId, userId: actor.userId, actorRole: actor.role, codeId: row.id });
      return { codeId: row.id, code, expiresAt: row.expiresAt.toISOString(), serverTime: row.createdAt.toISOString() };
    },

    /**
     * `POST /recipient-devices` (인증 없음, 등록 코드) — 코드를 대상자 폰 토큰으로 바꿉니다.
     * 한 트랜잭션: 코드 검증 → 폰 행 → 코드 사용 처리(조건부 업데이트) → 감사 로그 `RECIPIENT_PHONE_REGISTERED`.
     * 같은 코드로 동시에 두 번 바꿔도 한 번만 성공하고, 진 쪽은 폰 행까지 되돌아가 409입니다.
     * 요청의 `fcmToken`은 받기만 하고 쓰지 않습니다. 푸시 토큰은 등록한 폰이 토큰으로 `POST /push-tokens`를 불러 올립니다.
     */
    async register(body: RecipientDeviceRegistrationRequest, traceId: string): Promise<RecipientDeviceRegistrationResponse> {
      const tokenId = randomUUID();
      const registered = await db.transaction(async (tx) => {
        const verified = await verifyRecipientRegistrationCode(tx, body.code);
        const phone = await repo.insertRecipientDevice(tx, { recipientId: verified.recipientId, tokenId, appVersion: body.appVersion });
        await consumeRecipientRegistrationCode(tx, verified.codeId, phone.id);
        await audit(tx).record({
          action: "RECIPIENT_PHONE_REGISTERED",
          actor: { type: "DEVICE", id: phone.id },
          targetId: verified.recipientId,
          result: "SUCCESS",
          detail: { recipientDeviceId: phone.id, codeId: verified.codeId },
          traceId,
        });
        return { phone, recipientId: verified.recipientId };
      });
      logger.info("대상자 폰을 등록함", { traceId, recipientDeviceId: registered.phone.id, recipientId: registered.recipientId });
      return {
        recipientDeviceId: registered.phone.id,
        recipientDeviceToken: signRecipientDeviceToken({ recipientDeviceId: registered.phone.id, tokenId }, deps.jwtSecret),
        serverTime: registered.phone.registeredAt.toISOString(),
      };
    },

    /** `GET /recipient-devices/me` (대상자 폰 토큰) — 등록 상태. 끊긴 폰은 인증 단계에서 401 `DEVICE_TOKEN_REVOKED`입니다. */
    async me(phone: RecipientPhone): Promise<RecipientDeviceMeResponse> {
      const row = await repo.findRecipientDeviceRow(db, phone.recipientDeviceId);
      if (!row || row.revokedAt !== null) {
        throw appErrorOf("DEVICE_TOKEN_REVOKED");
      }
      const now = await repo.dbNow(db);
      const [help, selfCheck] = await Promise.all([
        repo.findOpenHelpRequest(db, row.recipientId),
        repo.findPendingSelfCheck(db, { recipientId: row.recipientId, recipientDeviceId: row.id }),
      ]);
      return {
        recipientDeviceId: row.id,
        status: "ACTIVE",
        registeredAt: row.registeredAt.toISOString(),
        serverTime: now.toISOString(),
        // 진행 중인 도움 요청: 남은 취소 시간과 119 접수 결과. 접수 결과가 `ACCEPTED`일 때만 앱이 "119에 신고했습니다"를 보입니다(F-ESC-07).
        helpRequest: help
          ? {
              incidentId: help.incidentId,
              status: help.status,
              cancelRemainingSec: helpCancelRemainingSec(help, { hasCall: help.callId !== null, now }, config.help),
              callResult: help.callId === null ? "PENDING" : resultOf({ result: help.callResult, acceptedAt: help.callAcceptedAt }),
            }
          : null,
        // 알림을 놓친 폰이 앱을 열 때 `RC-020`을 띄우는 데 씁니다. 답이 없어도 체인은 그대로 갑니다.
        selfCheck: selfCheck ? { incidentId: selfCheck.incidentId, requestedAt: selfCheck.requestedAt.toISOString() } : null,
      };
    },

    /** `GET /recipients/{recipientId}/recipient-devices` (관리자, 배정된 생활지원사) — 등록 현황(최신순, 끊긴 폰 포함). */
    async list(
      actor: RecipientDevicesActor,
      recipientId: string,
      query: RecipientDeviceListQuery,
    ): Promise<{ items: RecipientDeviceListItem[]; nextCursor: string | null }> {
      await assertPhoneManager(actor, recipientId);
      if (!(await repo.recipientExists(db, recipientId))) {
        throw notFound();
      }
      const cursor = query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined;
      const rows = await repo.listRecipientDevices(db, { recipientId, cursor, limit: query.limit });
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        items: page.map(itemOf),
        nextCursor: rows.length > query.limit && last ? encodeCursor({ registeredAt: last.registeredAtText, id: last.id }) : null,
      };
    },

    /**
     * `POST /recipient-devices/{recipientDeviceId}/revocation` (관리자, 배정된 생활지원사) — 연결 끊기. 끊기와 감사 로그는 한 트랜잭션입니다.
     * 생활지원사는 그 폰의 대상자에 배정돼 있어야 합니다. 없는 폰도 403 `RECIPIENT_NOT_ASSIGNED`로 답해 있는지를 알려 주지 않습니다.
     * 끊으면 그 폰이 주인인 푸시 토큰(`push_tokens.recipient_device_id`)도 같은 트랜잭션에서 지웁니다(#1003).
     * 이미 끊은 폰에 다시 부르면 처음 끊은 시각을 그대로 돌려주고 감사 로그를 더 남기지 않습니다.
     * 다시 쓰려면 등록 코드를 새로 발급해 다시 등록합니다(새 폰 ID).
     */
    async revoke(actor: RecipientDevicesActor, recipientDeviceId: string, traceId: string): Promise<RecipientDeviceRevocationResponse> {
      if (actor.role !== "ADMIN") {
        // 폰의 대상자는 바뀌지 않으므로 끊기 전에 한 번 읽어 배정을 확인합니다.
        await assertPhoneManager(actor, (await repo.findRecipientDeviceRow(db, recipientDeviceId))?.recipientId ?? null);
      }
      const revoked = await db.transaction(async (tx) => {
        const changed = await repo.revokeRecipientDevice(tx, recipientDeviceId, actor.userId);
        if (!changed) {
          return null;
        }
        // 끊은 폰의 FCM 토큰은 더 쓰지 않으므로 같은 트랜잭션에서 지웁니다(#1003). 감사 로그에는 지운 수만 남깁니다(칸 이름에 `token`이 들어가면 감사 로그 검사가 막습니다).
        const deletedPushCount = await repo.deleteRecipientDevicePushTokens(tx, changed.id);
        await audit(tx).record({
          action: "RECIPIENT_PHONE_DISCONNECTED",
          actor: { type: "USER", id: actor.userId },
          targetId: changed.recipientId,
          result: "SUCCESS",
          // 감사 로그에 역할 칸이 없어 끊은 사람의 역할을 여기에 남깁니다(F-AUTH-11 `[제안]`).
          detail: { recipientDeviceId: changed.id, actorRole: actor.role, deletedPushCount },
          traceId,
        });
        return changed;
      });
      if (!revoked) {
        const existing = await repo.findRecipientDeviceRow(db, recipientDeviceId);
        if (!existing) {
          throw notFound();
        }
        if (existing.revokedAt === null) {
          throw appErrorOf("INTERNAL_ERROR");
        }
        return { id: existing.id, status: "REVOKED", revokedAt: existing.revokedAt.toISOString() };
      }
      logger.info("대상자 폰 연결을 끊음", { traceId, userId: actor.userId, recipientDeviceId });
      return { id: revoked.id, status: "REVOKED", revokedAt: revoked.revokedAt.toISOString() };
    },
  };
}

export type RecipientDevicesService = ReturnType<typeof createRecipientDevicesService>;
