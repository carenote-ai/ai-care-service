import type {
  AdminDeviceListItem,
  DeviceListItem,
  DeviceListQuery,
  DeviceRegistrationCodeCreateRequest,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  DeviceRegistrationRequest,
  DeviceRegistrationResponse,
  DeviceRevocationResponse,
  DeviceUpdateRequest,
  Role,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, notFound, type DetectionConfig, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { evaluateDeviceStatus } from "@ai-care/shared/devices";
import { randomUUID } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import * as repo from "./device-management.repository.js";
import { signDeviceToken } from "./device-token.js";
import {
  consumeDeviceRegistrationCode,
  generateDeviceRegistrationCode,
  hashDeviceRegistrationCode,
  registrationCodeStatusOf,
  verifyDeviceRegistrationCode,
} from "./registration-code.js";

// 기기 등록 코드(QR) 발급·상태 조회, 기기 목록, 위치 라벨 수정, 토큰 폐기 (명세 02 F-DEV-01·05, 06장 2-3, 이슈 #94).
// - 역할 확인은 라우터가 하고, 이 서비스가 한 번 더 합니다(관리자 전용 동작, 배정 확인 `assertRecipientAccess`). 화면에서 버튼만 숨기지 않습니다.
// - 등록 코드 원문은 발급 응답에만 싣습니다. DB에는 해시만 두고, 로그·감사 로그에는 코드도 해시도 남기지 않습니다.
// - 기기 토큰은 서버에 저장하지 않습니다(`devices.token_id`만 둠). 폐기하면 `status`가 `REVOKED`가 되고, 기기 인증은 요청마다 DB의 이 값을 보므로
//   다음 요청부터 바로 401 `DEVICE_TOKEN_REVOKED`입니다. 열려 있는 실시간 연결은 `disconnectDevice`로 닫습니다.
// - 응답 필드는 허용 목록으로 고릅니다. 토큰 식별자·FCM 토큰은 어느 응답에도 없습니다.

export interface DeviceManagementDeps {
  db: NodePgDatabase<typeof schema>;
  /** 등록 교환(`POST /devices`)이 기기 토큰을 서명하는 키(`AUTH_JWT_SECRET`). 기기 인증(`createDeviceTokenVerifier`)과 같은 키입니다. */
  jwtSecret: string;
  config: DetectionConfig;
  logger: Logger;
  /**
   * 폐기한 기기의 열린 실시간(WebSocket) 연결을 닫습니다(#308 S7 덧붙임). 커밋한 뒤에 부릅니다.
   * 없으면 닫지 않습니다(실시간 없이 도는 시험). 그래도 그 연결의 다음 좌표와 재연결은 토큰 확인에서 거부됩니다.
   */
  disconnectDevice?: (deviceId: string, traceId: string) => Promise<void>;
}

export interface DeviceActor {
  userId: string;
  role: Role;
}

type DeviceRow = repo.DeviceRow;

/** 커서의 `createdAt`은 DB가 준 `created_at::text`(마이크로초, 예: `2026-12-10 03:00:00.123456+00`)입니다. 그 모양만 받습니다. */
const CursorPayload = z.object({
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/),
  id: z.uuid(),
});

export function createDeviceManagementService(deps: DeviceManagementDeps) {
  const { db, config, logger } = deps;
  const ttlMin = config.auth.device_code_ttl_min;
  const audit = (store: Parameters<typeof createAuditStore>[0]) => createAuditLog({ store: createAuditStore(store) });

  /**
   * 등록 코드 발급·상태 조회: 관리자 또는 그 대상자에게 배정된 생활지원사(F-DEV-01, 부록 B 334번, 이슈 #658).
   * 배정되지 않은 생활지원사는 403 `RECIPIENT_NOT_ASSIGNED`입니다.
   */
  async function assertCodeIssuer(actor: DeviceActor, recipientId: string): Promise<void> {
    if (actor.role !== "ADMIN" && actor.role !== "CARE_WORKER") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    await assertRecipientAccess(db, actor, recipientId);
  }

  /**
   * 감지 폰 수정·폐기: 관리자 또는 그 기기의 대상자에게 배정된 생활지원사(F-DEV-05, 12/18 사용자 결정, 부록 B 356번, 보안 확인 전, #958).
   * 사회복지사·보호자는 403 `AUTH_ROLE_FORBIDDEN`, 배정되지 않은 생활지원사는 403 `RECIPIENT_NOT_ASSIGNED`입니다.
   * 기기의 대상자는 바뀌지 않으므로 바꾸기 전에 한 번 읽어 확인합니다. 없는 기기도 생활지원사에게는 `RECIPIENT_NOT_ASSIGNED`입니다(있는지를 알려 주지 않음).
   */
  async function assertDeviceManager(actor: DeviceActor, deviceId: string): Promise<void> {
    if (actor.role === "ADMIN") {
      return;
    }
    if (actor.role !== "CARE_WORKER") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    const row = await repo.findDeviceRow(db, deviceId);
    if (!row) {
      throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
    }
    await assertRecipientAccess(db, actor, row.recipientId);
  }

  /** 관리자 전용 동작. 라우터의 역할 확인과 별도로 서비스에서도 막습니다. */
  function assertAdmin(actor: DeviceActor): void {
    if (actor.role !== "ADMIN") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
  }

  function itemOf(row: DeviceRow, now: Date): DeviceListItem {
    return {
      id: row.id,
      recipientId: row.recipientId,
      location: row.location,
      label: row.label,
      status: row.status,
      registeredAt: row.createdAt.toISOString(),
      revokedAt: row.revokedAt?.toISOString() ?? null,
      health: evaluateDeviceStatus(row, config.device, now),
      isDemoModeAllowed: row.isDemoModeAllowed,
    };
  }

  function pageOf<R extends DeviceRow, T>(rows: R[], limit: number, map: (row: R) => T): { items: T[]; nextCursor: string | null } {
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(map),
      nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.createdAtText, id: last.id }) : null,
    };
  }

  const cursorOf = (query: DeviceListQuery) => (query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined);

  return {
    /**
     * `POST /recipients/{recipientId}/device-registration-codes` (관리자, 배정된 생활지원사) — 1회용 등록 코드를 만듭니다.
     * 코드는 이 대상자와 위치 라벨에 묶이고 `auth.device_code_ttl_min` 뒤(DB 시각)에 만료됩니다. 발급은 감사 로그에 남깁니다(같은 트랜잭션).
     * 같은 사람이 같은 대상자에게 낸 대기 중 코드는 같은 트랜잭션에서 만료시킵니다("새로 만들기"를 누르면 앞의 QR은 못 씀. `[제안]`).
     */
    async issueRegistrationCode(
      actor: DeviceActor,
      recipientId: string,
      body: DeviceRegistrationCodeCreateRequest,
      traceId: string,
    ): Promise<DeviceRegistrationCodeCreateResponse> {
      await assertCodeIssuer(actor, recipientId);
      if (!(await repo.recipientExists(db, recipientId))) {
        throw notFound();
      }
      const code = generateDeviceRegistrationCode();
      const row = await db.transaction(async (tx) => {
        await repo.expirePendingRegistrationCodes(tx, { recipientId, createdBy: actor.userId });
        const inserted = await repo.insertRegistrationCode(tx, {
          recipientId,
          location: body.location,
          label: body.label,
          codeHash: hashDeviceRegistrationCode(code),
          createdBy: actor.userId,
          ttlMin,
        });
        await audit(tx).record({
          action: "DEVICE_REGISTRATION_CODE_ISSUED",
          actor: { type: "USER", id: actor.userId },
          targetId: recipientId,
          result: "SUCCESS",
          // 코드와 해시, 표시 이름은 넣지 않습니다. 감사 로그에 역할 칸이 없어 발급한 사람의 역할을 여기에 남깁니다(`[제안]`, 부록 B 334번).
          detail: { codeId: inserted.id, location: inserted.location, actorRole: actor.role },
          traceId,
        });
        return inserted;
      });
      logger.info("기기 등록 코드를 발급함", { traceId, userId: actor.userId, codeId: row.id });
      return {
        codeId: row.id,
        code,
        location: row.location,
        label: row.label,
        expiresAt: row.expiresAt.toISOString(),
        // 넣은 시각(트랜잭션 시작의 DB 시각). 화면이 남은 시간을 자기 시계와 상관없이 셉니다.
        serverTime: row.createdAt.toISOString(),
      };
    },

    /** `GET /device-registration-codes/{codeId}` (관리자, 배정된 생활지원사) — 대기·사용됨·만료와 등록된 기기. 코드 원문은 없습니다. */
    async getRegistrationCodeStatus(actor: DeviceActor, codeId: string): Promise<DeviceRegistrationCodeStatusResponse> {
      if (actor.role !== "ADMIN" && actor.role !== "CARE_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const row = await repo.findRegistrationCode(db, codeId);
      if (!row) {
        // 생활지원사에게는 없는 코드와 담당이 아닌 코드를 같게 답합니다.
        throw actor.role === "ADMIN" ? notFound() : appErrorOf("RECIPIENT_NOT_ASSIGNED");
      }
      await assertRecipientAccess(db, actor, row.recipientId);
      const now = new Date(row.now);
      return {
        codeId: row.id,
        recipientId: row.recipientId,
        status: registrationCodeStatusOf(row, now),
        expiresAt: row.expiresAt.toISOString(),
        usedAt: row.usedAt?.toISOString() ?? null,
        device: row.deviceId && row.deviceLocation && row.deviceLabel !== null ? { id: row.deviceId, location: row.deviceLocation, label: row.deviceLabel } : null,
        serverTime: now.toISOString(),
      };
    },

    /**
     * `GET /recipients/{recipientId}/devices` — 배정된 담당자와 관리자. 그 대상자의 기기만 돌려줍니다.
     * 배정되지 않은 담당자는 403 `RECIPIENT_NOT_ASSIGNED`입니다(없는 대상자도 같은 응답).
     */
    async listForRecipient(actor: DeviceActor, recipientId: string, query: DeviceListQuery): Promise<{ items: DeviceListItem[]; nextCursor: string | null }> {
      if (actor.role !== "ADMIN" && actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      await assertRecipientAccess(db, actor, recipientId);
      if (actor.role === "ADMIN" && !(await repo.recipientExists(db, recipientId))) {
        throw notFound();
      }
      const rows = await repo.listRecipientDevices(db, { recipientId, cursor: cursorOf(query), limit: query.limit });
      const now = await repo.dbNow(db);
      return pageOf(rows, query.limit, (row) => itemOf(row, now));
    },

    /** `GET /devices` (관리자) — 전체 기기. 대상자 번호와 이름을 더합니다. */
    async listAll(actor: DeviceActor, query: DeviceListQuery): Promise<{ items: AdminDeviceListItem[]; nextCursor: string | null }> {
      assertAdmin(actor);
      const rows = await repo.listAllDevices(db, { cursor: cursorOf(query), limit: query.limit });
      const now = await repo.dbNow(db);
      return pageOf(rows, query.limit, (row) => ({ ...itemOf(row, now), recipientCode: row.recipientCode, recipientName: row.recipientName }));
    },

    /**
     * `POST /devices` (인증 없음, 등록 코드) — 감지 폰이 QR의 등록 코드를 기기 토큰으로 바꿉니다(F-DEV-02, 이슈 #96).
     * - 한 트랜잭션: 코드 검증(#94) → 기기 행 → 코드 사용 처리(조건부 업데이트) → 감사 로그 `DEVICE_REGISTERED`.
     *   같은 코드로 동시에 두 번 바꿔도 사용 처리가 한 번만 성공하고, 진 쪽은 기기 행까지 되돌아가 409입니다.
     * - 쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료·취소된 코드는 409 `REGISTRATION_CODE_EXPIRED`입니다.
     *   없는 코드(틀린 코드)도 `REGISTRATION_CODE_EXPIRED`로 답해 코드가 있는지를 알려 주지 않습니다(#94 `[제안]`을 이 PR에서 그대로 정함).
     * - 응답의 기기 토큰과 대상자 이름·읍·면·동 주소는 이 응답에만 한 번 싣습니다. 로그·감사 로그에는 코드, 토큰, FCM 토큰, 이름, 주소를 넣지 않습니다.
     */
    async register(body: DeviceRegistrationRequest, traceId: string): Promise<DeviceRegistrationResponse> {
      const tokenId = randomUUID();
      const registered = await db.transaction(async (tx) => {
        const verified = await verifyDeviceRegistrationCode(tx, body.code);
        const recipient = await repo.findRecipientForRegistration(tx, verified.recipientId);
        if (!recipient) {
          // 검증 뒤 대상자가 지워진 드문 경우. 없는 코드와 같게 답합니다.
          throw appErrorOf("REGISTRATION_CODE_EXPIRED");
        }
        const device = await repo.insertRegisteredDevice(tx, {
          recipientId: verified.recipientId,
          location: verified.location,
          label: verified.label,
          tokenId,
          appVersion: body.appVersion,
          fcmToken: body.fcmToken,
        });
        await consumeDeviceRegistrationCode(tx, verified.codeId, device.id);
        await audit(tx).record({
          action: "DEVICE_REGISTERED",
          actor: { type: "DEVICE", id: device.id },
          targetId: device.id,
          result: "SUCCESS",
          // 코드·토큰·FCM 토큰·표시 이름·대상자 이름·주소는 넣지 않습니다.
          detail: { recipientId: verified.recipientId, codeId: verified.codeId, location: device.location },
          traceId,
        });
        return { device, recipient, recipientId: verified.recipientId };
      });
      logger.info("기기를 등록함", { traceId, deviceId: registered.device.id, recipientId: registered.recipientId });
      return {
        deviceId: registered.device.id,
        deviceToken: signDeviceToken({ deviceId: registered.device.id, tokenId }, deps.jwtSecret),
        location: registered.device.location,
        label: registered.device.label,
        recipient: { name: registered.recipient.name, addressRegion: registered.recipient.addressRegion },
        // 기기 행을 넣은 트랜잭션의 DB 시각
        serverTime: registered.device.createdAt.toISOString(),
      };
    },

    /**
     * `PATCH /devices/{deviceId}` (관리자, 배정된 생활지원사) — 위치 라벨·표시 이름, "데모 모드 허용"(03 F-DET-08, #162) 수정.
     * 데모 모드 허용은 관리자만 바꿉니다. 생활지원사가 보내면 아무것도 바꾸지 않고 403 `AUTH_ROLE_FORBIDDEN`입니다(F-DEV-05, #958).
     * 데모 모드 허용이 켜진 기기의 사건은 서버가 테스트로 표시합니다(보안 SR-20). 감지 앱은 다음 설정 받기 때 바뀐 값을 읽습니다.
     * 폐기한 기기는 고치지 않습니다(사건 이력에 남은 위치 표시가 달라지지 않게). 그때의 답은 없는 기기와 같은 404입니다(전용 오류 코드가 명세에 없음, `[제안]`).
     */
    async update(actor: DeviceActor, deviceId: string, body: DeviceUpdateRequest): Promise<DeviceListItem> {
      if (actor.role !== "ADMIN" && body.isDemoModeAllowed !== undefined) {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      await assertDeviceManager(actor, deviceId);
      const row = await repo.updateDeviceLabels(db, deviceId, {
        ...(body.location !== undefined ? { location: body.location } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.isDemoModeAllowed !== undefined ? { isDemoModeAllowed: body.isDemoModeAllowed } : {}),
      });
      if (!row) {
        throw notFound();
      }
      return itemOf(row, await repo.dbNow(db));
    },

    /**
     * `POST /devices/{deviceId}/revocation` (관리자, 배정된 생활지원사) — 기기 토큰 폐기. 폐기와 감사 로그는 한 트랜잭션입니다.
     * 이미 폐기한 기기에 다시 부르면 처음 폐기 시각을 그대로 돌려주고 감사 로그를 더 남기지 않습니다.
     * 재등록은 등록 코드를 새로 발급해 다시 거칩니다(새 기기 ID). 토큰 자동 교체는 없습니다.
     */
    async revoke(actor: DeviceActor, deviceId: string, traceId: string): Promise<DeviceRevocationResponse> {
      await assertDeviceManager(actor, deviceId);
      const revoked = await db.transaction(async (tx) => {
        const changed = await repo.revokeDevice(tx, deviceId);
        if (!changed) {
          return null;
        }
        await audit(tx).record({
          action: "DEVICE_TOKEN_REVOKED",
          actor: { type: "USER", id: actor.userId },
          targetId: deviceId,
          result: "SUCCESS",
          // 감사 로그에 역할 칸이 없어 폐기한 사람의 역할을 여기에 남깁니다(`[제안]`, #958).
          detail: { recipientId: changed.recipientId, actorRole: actor.role },
          traceId,
        });
        return changed;
      });
      if (!revoked) {
        const existing = await repo.findDeviceRow(db, deviceId);
        if (!existing) {
          throw notFound();
        }
        if (existing.status !== "REVOKED" || existing.revokedAt === null) {
          // 상태가 그 사이 바뀐 드문 경우. 폐기됐다고 답하지 않습니다.
          throw appErrorOf("INTERNAL_ERROR");
        }
        return { id: existing.id, status: "REVOKED", revokedAt: existing.revokedAt.toISOString() };
      }
      logger.info("기기 토큰을 폐기함", { traceId, userId: actor.userId, deviceId });
      // 열린 실시간 연결을 닫습니다. 못 닫아도 폐기는 끝났고, 그 연결의 다음 좌표·재연결은 토큰 확인에서 거부됩니다.
      try {
        await deps.disconnectDevice?.(deviceId, traceId);
      } catch (error) {
        logger.error("폐기한 기기의 실시간 연결을 닫지 못함", { traceId, deviceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
      return { id: revoked.id, status: "REVOKED", revokedAt: revoked.revokedAt.toISOString() };
    },
  };
}

export type DeviceManagementService = ReturnType<typeof createDeviceManagementService>;
