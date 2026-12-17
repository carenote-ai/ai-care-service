import { AdminFallSensitivityChangedDetail, FallSensitivityPreset, FallSensitivityResponse, type FallSensitivityPresetValues } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, FALL_SENSITIVITY_PRESETS, type AppliedConfig, type FallSensitivityPresetName } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "../auth/access.js";
import { configVersionEntryFor, keepConfigVersion, readFallSensitivity, type FallSensitivityState } from "../devices/device-config.js";

// 낙상 감지 민감도 고르기 `GET`·`PUT /settings/fall-sensitivity` (명세 02 F-ADM-04, 06장 3-12, 01장 5, 07장 4-8, 부록 B 327번, 이슈 #673).
// - 관리자는 키별 값을 입력하지 않고 묶음 이름(`sit`·`high`·`normal`·`low`) 하나만 고릅니다. 묶음의 값은 `config/detection.yaml`에만 있습니다.
// - 저장은 한 트랜잭션입니다: `fall_sensitivity_settings`의 한 줄을 쓰고, 새 묶음을 덮은 감지 값과 설정 버전을 `detection_config_versions`에
//   넣고(있으면 그대로), 감사 로그 `ADMIN_FALL_SENSITIVITY_CHANGED`를 남깁니다. 감사 로그를 저장하지 못하면 묶음도 바뀌지 않습니다.
// - 감지 기기는 다음 설정 받기(`device.config_poll_min`) 뒤부터 새 값을 씁니다. 감지 설정 응답은 요청마다 이 줄을 읽습니다(device-config.ts).

type Db = NodePgDatabase<typeof schema>;
const { fallSensitivitySettings } = schema;

export interface FallSensitivityDeps {
  db: Db;
  /** 기동 때 읽은 설정과 적용된 프로필 이름 */
  applied: AppliedConfig;
}

const camel = (key: string) => key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** 설정 파일의 묶음 하나를 응답 모양(구역·키 camelCase)으로 옮깁니다(06장 3-12, 감지 설정 3-9와 같은 규칙). */
function presetValuesOf(applied: AppliedConfig, preset: FallSensitivityPresetName): FallSensitivityPresetValues {
  const values = applied.config.fall_sensitivity.presets[preset];
  const out: Record<string, Record<string, unknown>> = {};
  for (const [section, entries] of Object.entries(values)) {
    out[camel(section)] = Object.fromEntries(Object.entries(entries as Record<string, unknown>).map(([key, value]) => [camel(key), value]));
  }
  return out as FallSensitivityPresetValues;
}

/** 응답 `data`. 계약으로 검사하고, 계약에 있는 칸만 담습니다. */
export function fallSensitivityResponseOf(applied: AppliedConfig, state: FallSensitivityState): FallSensitivityResponse {
  const defaultPreset = applied.config.fall_sensitivity.default_preset;
  const presets = Object.fromEntries(FALL_SENSITIVITY_PRESETS.map((preset) => [preset, presetValuesOf(applied, preset)]));
  return FallSensitivityResponse.parse({
    preset: state.preset,
    defaultPreset,
    isDefault: state.preset === defaultPreset,
    presets,
    updatedBy: state.updatedBy,
    updatedAt: state.updatedAt?.toISOString() ?? null,
  });
}

/**
 * 요청 본문의 묶음 이름. `preset`이 없거나 문자열이 아니거나 모르는 칸이 있으면 400 `VALIDATION_FAILED`,
 * 네 묶음이 아닌 문자열이면 400 `FALL_SENSITIVITY_NOT_ALLOWED`입니다(06장 3-12).
 */
export function presetOfBody(body: unknown): FallSensitivityPresetName {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  const keys = isObject ? Object.keys(body) : [];
  const value = isObject ? (body as { preset?: unknown }).preset : undefined;
  if (typeof value !== "string" || keys.some((key) => key !== "preset")) {
    throw appErrorOf("VALIDATION_FAILED");
  }
  const parsed = FallSensitivityPreset.safeParse(value);
  if (!parsed.success) {
    throw appErrorOf("FALL_SENSITIVITY_NOT_ALLOWED");
  }
  return parsed.data;
}

export interface FallSensitivityService {
  view(user: AuthUser, traceId: string): Promise<FallSensitivityResponse>;
  update(user: AuthUser, body: unknown, traceId: string): Promise<FallSensitivityResponse>;
}

export function createFallSensitivityService(deps: FallSensitivityDeps): FallSensitivityService {
  const { db, applied } = deps;
  // 기동 때 계약과 맞는지 한 번 봅니다(묶음 값이 계약 범위를 벗어나면 요청마다 500이 나지 않게 켜질 때 드러냄).
  fallSensitivityResponseOf(applied, { preset: applied.config.fall_sensitivity.default_preset, updatedBy: null, updatedAt: null });

  // 라우터의 역할 확인에 더해 서비스 계층에서도 확인합니다. 관리자가 아니면 감사 로그도 남기지 않습니다.
  const requireAdmin = (user: AuthUser) => {
    if (user.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  };

  return {
    async view(user, traceId) {
      requireAdmin(user);
      const data = fallSensitivityResponseOf(applied, await readFallSensitivity(db, applied.config));
      // `GET /settings/detection`과 같이 조회를 남깁니다(F-OPS-05). 값은 남기지 않습니다.
      await createAuditLog({ store: createAuditStore(db) }).record({
        action: "ADMIN_SETTINGS_VIEWED",
        actor: { type: "USER", id: user.userId },
        result: "SUCCESS",
        detail: { view: "FALL_SENSITIVITY", preset: data.preset },
        traceId,
      });
      return data;
    },

    async update(user, body, traceId) {
      requireAdmin(user);
      const preset = presetOfBody(body);
      const state = await db.transaction(async (tx) => {
        // 한 줄을 잠가 동시에 저장해도 이전 묶음이 어긋나지 않게 합니다. 줄이 없으면 처음 값이 이전 묶음입니다.
        const [locked] = await tx.select({ preset: fallSensitivitySettings.preset }).from(fallSensitivitySettings).for("update").limit(1);
        const previousPreset = locked?.preset ?? applied.config.fall_sensitivity.default_preset;
        const [saved] = await tx
          .insert(fallSensitivitySettings)
          .values({ preset, updatedBy: user.userId })
          .onConflictDoUpdate({ target: fallSensitivitySettings.singleton, set: { preset, updatedBy: user.userId, updatedAt: sql`now()` } })
          .returning({ preset: fallSensitivitySettings.preset, updatedBy: fallSensitivitySettings.updatedBy, updatedAt: fallSensitivitySettings.updatedAt });
        // 새 묶음을 덮은 감지 값의 버전을 보관합니다. 바꾸기 전 버전으로 보낸 낙상 이벤트도 그 버전의 값으로 다시 계산합니다(F-DET-03 4번).
        await keepConfigVersion(tx, applied.profile, configVersionEntryFor(applied.config, preset));
        const detail = AdminFallSensitivityChangedDetail.parse({ previousPreset, newPreset: preset });
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "ADMIN_FALL_SENSITIVITY_CHANGED",
          actor: { type: "USER", id: user.userId },
          result: "SUCCESS",
          detail,
          traceId,
        });
        return saved!;
      });
      return fallSensitivityResponseOf(applied, state);
    },
  };
}
