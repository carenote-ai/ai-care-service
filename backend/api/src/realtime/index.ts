import type { Logger, PushSender, DetectionConfig, SendOpsAlert } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { createRecheckRequester, createRecoveryApplier, createRecoveryWatch, type NotifyRecovered119 } from "@ai-care/shared/escalation";
import type { Outbox } from "@ai-care/shared/queue";
import { createIncidentUpdatedNotifier, type LiveKitConfig, type ModeKeepConditions, type RedisLike } from "@ai-care/shared/realtime";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { DeviceTokenVerifier } from "../devices/device-token.js";
import { findDevice } from "../devices/device-events.repository.js";
import { createLiveStream } from "../live/stream.js";
import { createRealtimeGateway, type LiveSubscriptionDeps } from "./gateway.js";
import type { IncidentRealtimeHooks } from "./hooks.js";
import { createDbModeConditions, createIncidentModeService } from "./incident-mode.service.js";
import { createRecheckService } from "./recheck.service.js";
import * as repo from "./repository.js";
import { realScheduler, type Scheduler } from "./scheduler.js";
import type { UserTokenVerifier } from "./user-token.js";

// 실시간 기능(#101)을 한 번에 엮습니다. main.ts와 시험이 이 함수 하나로 만듭니다.

export interface RealtimeDeps {
  db: NodePgDatabase<typeof schema>;
  redis: RedisLike;
  config: DetectionConfig;
  logger: Logger;
  /** 운영 알림(#80). 재확인 좌표 거부의 보안 이벤트 몰림(`DEVICE_SECURITY_EVENT_BURST`, #406)에 씁니다. */
  sendOpsAlert: SendOpsAlert;
  /** 끊긴 기기에 보내는 FCM 데이터 메시지(`CHECK_STATE`). `devices/device-push.ts`가 고릅니다(#1004). */
  push: PushSender;
  /** 사용자 접근 토큰 검증. 12/10 통합 때 #82의 함수로 바꿉니다. */
  verifyUserToken: UserTokenVerifier;
  verifyDeviceToken: DeviceTokenVerifier;
  /** 사건 모드 유지 조건. 생략하면 체인 진행만 보는 `createDbModeConditions()`(나머지는 #134·#135) */
  conditions?: ModeKeepConditions;
  scheduler?: Scheduler;
  /**
   * 좌표로 회복을 적용할 때 쓰는 아웃박스와 119 뒤 회복의 정상 회복 알림(#109). 없으면 API는 회복을 적용하지 않고 워커의 단계 확인·재확인이 봅니다.
   */
  recovery?: { outbox: Pick<Outbox, "transaction">; notifyRecovered119?: NotifyRecovered119 };
  /** 실시간 열람 구독(#182). 생략하면 `SUBSCRIBE`를 받지 않습니다. */
  live?: LiveSubscriptionDeps;
  /**
   * 영상 송출 지시(#185). LiveKit 설정이 있으면 영상에 동의한 대상자의 사건에서 감지 기기에 `STREAM_START`를 보냅니다. 생략하거나 `liveKit`이 null이면 보내지 않습니다.
   * 아웃박스는 1차 알림 뒤 송출 지시를 낼 때 방 행과 만료 메시지를 넣는 데 씁니다.
   */
  stream?: { liveKit: LiveKitConfig | null; outbox: Pick<Outbox, "transaction"> };
}

export function createRealtime(deps: RealtimeDeps) {
  const { db, redis, config, logger } = deps;
  const scheduler = deps.scheduler ?? realScheduler;

  const stream = deps.stream ? createLiveStream({ db, config, ...deps.stream }) : undefined;
  const modes = createIncidentModeService({ db, redis, push: deps.push, conditions: deps.conditions ?? createDbModeConditions(db), config, logger, ...(stream ? { stream } : {}) });
  const incidentUpdated = createIncidentUpdatedNotifier({ redis, logger });
  const applyRecovery = deps.recovery
    ? createRecoveryApplier({
        db,
        outbox: deps.recovery.outbox,
        watch: createRecoveryWatch(redis),
        alert: config.alert,
        logger,
        notifyIncidentUpdated: incidentUpdated,
        ...(deps.recovery.notifyRecovered119 ? { notifyRecovered119: deps.recovery.notifyRecovered119 } : {}),
      })
    : undefined;
  const rechecks = createRecheckService({ db, redis, config, modes, sendOpsAlert: deps.sendOpsAlert, logger, ...(applyRecovery ? { applyRecovery } : {}) });

  const gateway = createRealtimeGateway({
    config,
    scheduler,
    redis,
    logger,
    verifyUserToken: deps.verifyUserToken,
    verifyDeviceToken: deps.verifyDeviceToken,
    async findDevice(deviceId, tokenId) {
      const row = await findDevice(db, deviceId);
      if (!row || row.tokenId !== tokenId) {
        return null;
      }
      return {
        id: row.id,
        recipientId: row.recipientId,
        tokenId: row.tokenId,
        isActive: row.status === "ACTIVE" && row.revokedAt === null && row.recipientStatus === "ACTIVE",
      };
    },
    canViewRecipient: (user, recipientId) => repo.canViewRecipient(db, user, recipientId),
    currentCommands: (recipientId, deviceId) => modes.currentCommands(recipientId, deviceId),
    handleFrame: (device, message) => rechecks.handleFrame(device, message),
    live: deps.live,
  });

  // 재확인 요청(#105). 워커가 2차 무응답 뒤에 쓰는 것과 같은 공통 함수입니다. 판정과 좌표를 받은 시각은 같은 Redis 서버 시각입니다(#105 독립 검토 minor 6번).
  const recheckRequester = createRecheckRequester({ db, redis, push: deps.push, config, logger });
  const hooks: IncidentRealtimeHooks = {
    incidentUpdated,
    async incidentCreated(input) {
      await modes.startIncidentMode(input);
    },
    async recheckRequested(input) {
      await recheckRequester.publish({ ...input, previousRequestId: null, isRetry: false });
    },
    async recheckEnded(input) {
      await recheckRequester.end(input);
    },
  };

  return { gateway, modes, rechecks, hooks, incidentUpdated };
}

export type Realtime = ReturnType<typeof createRealtime>;
