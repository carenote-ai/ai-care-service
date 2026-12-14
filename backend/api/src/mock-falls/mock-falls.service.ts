import type { ErrorCode, MockFallRequest, MockFallResponse, MockFallTargetsResponse } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, type Logger } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "../auth/access.js";
import type { DeviceEventService, FallEventResult } from "../devices/device-events.service.js";
import { buildMockFallEvent } from "./mock-fall-event.js";
import * as repo from "./mock-falls.repository.js";
import { MOCK_FALL_ROLES, notifyOutsideAudit } from "./mock-falls.security.js";

// 관리자 모의 낙상 (명세 02 F-ADM-05, 06장 3-11, 부록 B 291~299번, 이슈 #415).
// 처리 순서: 역할 확인(라우터, 관리자) → 스위치 → 대상 기기 → 끝나지 않은 사건 → 낙상 이벤트를 만들어 기기 이벤트 처리 함수(`receive()`)에 넣음
// (사건 행과 모의 표시는 그 함수의 한 트랜잭션) → 감사 로그.
// 기기 토큰을 발급하지 않고 쓰지도 않습니다. 기기 인증을 거치지 않고 서버 안에서 `receive()`를 부르므로 토큰과 서명 비밀값이 응답·로그·화면에 나갈 길이 없습니다.

export interface MockFallDeps {
  db: NodePgDatabase<typeof schema>;
  /** 환경변수 `MOCK_FALL_ENABLED`가 켜져 있는가(`isMockFallEnabled`). 꺼져 있으면 목록은 비고 보내기는 403입니다. */
  enabled: boolean;
  /** 기기 이벤트 처리. 실제 낙상과 같은 함수입니다. */
  deviceEvents: Pick<DeviceEventService, "receive">;
  /**
   * 서버의 지금 설정 버전(#95). 모의 이벤트에 실어 서버 최종 확인이 지금 설정으로 계산하게 합니다.
   * 없으면 `MOCK_FALL_CONFIG_VERSION`을 싣고, 보관에 없는 버전이라 사건이 점수 불일치(MISMATCH)로 표시됩니다(DB만 도는 시험용).
   */
  configVersion?: string;
  logger: Logger;
  /** 시험에서 시각을 고정할 때 씁니다. 이벤트의 시각만 정하고, 사건 시각은 `receive()`가 DB 시각으로 정합니다. */
  now?: () => Date;
}

/** 거부 사유(감사 로그 `detail.reason`). 응답의 오류 코드와 같습니다. */
type RejectReason = Extract<ErrorCode, "MOCK_FALL_DISABLED" | "MOCK_FALL_DEVICE_NOT_ALLOWED" | "MOCK_FALL_INCIDENT_IN_PROGRESS">;

/** `receive()`의 결과가 낙상 처리 결과인가. 이 서비스는 낙상 이벤트만 넣으므로 아니면 코드 오류입니다. */
const isFallResult = (result: { data: unknown }): result is FallEventResult =>
  typeof result.data === "object" && result.data !== null && typeof (result.data as { incidentId?: unknown }).incidentId === "string";

export function createMockFallService(deps: MockFallDeps) {
  const { db, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const audit = createAuditLog({ store: createAuditStore(db) });

  /**
   * 감사 로그 한 줄. 사건을 만든 뒤 저장이 실패해도 응답은 바꾸지 않습니다(사건은 이미 커밋됐고 체인이 돕니다). 대신 오류 로그를 남깁니다.
   * 관리자 동작은 비상 기록 대상이 아닙니다(F-OPS-05).
   */
  async function record(admin: AuthUser, deviceId: string, traceId: string, detail: { scenario: string; incidentId?: string; reason?: RejectReason }): Promise<void> {
    try {
      await audit.record({
        action: "ADMIN_MOCK_FALL_TRIGGERED",
        actor: { type: "USER", id: admin.userId },
        targetId: deviceId,
        result: detail.reason === undefined ? "SUCCESS" : "FAILURE",
        detail: { ...detail, traceId },
        traceId,
      });
    } catch (error) {
      logger.error("모의 낙상 감사 로그를 남기지 못함", { traceId, userId: admin.userId, deviceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  async function reject(admin: AuthUser, request: MockFallRequest, traceId: string, reason: RejectReason, details: unknown = null): Promise<never> {
    await record(admin, request.deviceId, traceId, { scenario: request.scenario, reason });
    logger.info("관리자 모의 낙상을 거부함", { traceId, userId: admin.userId, deviceId: request.deviceId, reason });
    throw appErrorOf(reason, details);
  }

  return {
    /** `GET /mock-fall-targets`. 꺼져 있으면 빈 목록입니다. 대상자 이름은 싣지 않습니다. */
    async targets(): Promise<MockFallTargetsResponse> {
      if (!deps.enabled) {
        return { enabled: false, devices: [] };
      }
      const rows = await repo.listTargets(db);
      const open = await repo.findOpenIncidentIds(db, [...new Set(rows.map((row) => row.recipientId))]);
      return {
        enabled: true,
        devices: rows.map((row) => ({ deviceId: row.deviceId, label: row.label, recipientCode: row.recipientCode, activeIncidentId: open.get(row.recipientId) ?? null })),
      };
    },

    /** `POST /mock-falls`. 만든 사건을 돌려줍니다. */
    async trigger(admin: AuthUser, request: MockFallRequest, traceId: string): Promise<MockFallResponse> {
      // 라우터가 역할을 이미 봤지만 서비스에서도 한 번 더 막습니다(라우터 검사만으로 끝내지 않음, 규약 5-5). 이 거부는 감사 로그에 남기지 않습니다.
      if (!(MOCK_FALL_ROLES as readonly string[]).includes(admin.role)) {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      if (!deps.enabled) {
        return reject(admin, request, traceId, "MOCK_FALL_DISABLED");
      }
      // 없는 기기도 대상이 아닌 기기와 같은 409로 답해 대상 기기 여부를 드러내지 않습니다(06장 3-11).
      const target = await repo.findTarget(db, request.deviceId);
      if (!target) {
        return reject(admin, request, traceId, "MOCK_FALL_DEVICE_NOT_ALLOWED");
      }
      // 실제 낙상처럼 합치지 않고 거부합니다(F-ADM-05 8번). 이 확인은 `receive()`의 대상자 잠금 밖이라, 그 사이 생긴 사건은 `receive()`가 잠금 안에서 다시 보고 막습니다.
      const openId = (await repo.findOpenIncidentIds(db, [target.recipientId])).get(target.recipientId);
      if (openId) {
        return reject(admin, request, traceId, "MOCK_FALL_INCIDENT_IN_PROGRESS", { incidentId: openId });
      }

      const event = buildMockFallEvent({ now: now(), ...(deps.configVersion ? { configVersion: deps.configVersion } : {}) });
      const result = await deps.deviceEvents.receive(
        // 대상 기기 조건에 "데모 모드 허용"이 있어 사건은 기존 규칙대로 테스트(`is_test`)가 됩니다(F-ADM-05 4번).
        { id: target.deviceId, recipientId: target.recipientId, label: target.label, isDemoModeAllowed: true },
        event,
        traceId,
        { mockFall: { scenario: request.scenario, requestedBy: admin.userId } },
      );
      if (!isFallResult(result)) {
        throw new Error("모의 낙상 이벤트가 낙상으로 처리되지 않음");
      }
      const { incidentId, merged } = result.data;
      if (result.mockFallRefused || merged) {
        // 버튼을 두 번 빨리 눌렀거나 그 사이 실제 사건이 생겨 위 확인을 지난 뒤 끝나지 않은 사건이 보인 경우:
        // `receive()`가 대상자 잠금 안에서 아무것도 쓰지 않고 돌려줬습니다(`merged`는 한 번 더 막는 것).
        return reject(admin, request, traceId, "MOCK_FALL_INCIDENT_IN_PROGRESS", { incidentId });
      }
      // 사건과 알림은 이미 커밋됐으므로 감사 로그를 먼저 남깁니다. 아래 요약 조회가 실패해도 누가 눌렀는지는 남습니다.
      await record(admin, request.deviceId, traceId, { scenario: request.scenario, incidentId });
      await notifyOutsideAudit({ adminUserId: admin.userId, deviceId: request.deviceId, scenario: request.scenario, incidentId, traceId }, logger);
      const summary = await repo.findIncidentSummary(db, incidentId);
      if (!summary) {
        throw new Error("만든 모의 낙상 사건을 찾지 못함");
      }
      return { incidentId, displayNo: summary.displayNo, scenario: request.scenario, status: summary.status };
    },
  };
}

export type MockFallService = ReturnType<typeof createMockFallService>;
