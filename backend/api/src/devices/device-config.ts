import { createHash } from "node:crypto";
import { DeviceConfigDetection, DeviceConfigResponse, type DetectionProfile } from "@ai-care/contracts";
import { fallConfigSchema, type AppliedConfig, type DetectionConfig } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { desc, eq, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FallConfig, FallConfigResolver } from "./fall-verification.js";

// 감지 설정값 배포와 설정 버전 보관 (명세 02 F-DEV-06, 06장 3-9, 03 F-DET-03 5번, 이슈 #95).
// - 감지 값은 `config/detection.yaml`에서 현재 프로필을 합친 값 중 감지 폰이 쓰는 키만 고른 것입니다(허용 목록 `DETECTOR_KEYS`).
// - 설정 버전은 그 감지 값으로 만든 해시입니다. 값이 같으면 버전도 같고, 감지 값이 아닌 키(보고서·인증 등)를 바꿔도 버전은 그대로입니다.
//   버전 글자 형식은 명세가 예시("2026-12-01.1")만 두어 이 파일에서 정했습니다(`[제안]`, PR 본문).
// - 서버는 켜질 때 지금 버전을 `detection_config_versions`에 넣고, 지금 버전이 아닌 것 중 가장 늦게 켜진 버전을 직전 버전으로 씁니다.

/** 감지 폰에 보내는 키(설정 파일 이름). 섹션 이름과 키 이름을 camelCase로 바꾼 것이 응답의 `detection`입니다. */
export const DETECTOR_KEYS = {
  lying: [
    "torso_angle_deg",
    "still_window_sec",
    "still_move_ratio",
    "baseline_ratio",
    "baseline_days",
    "sleep_still_min",
    "after_recovery_still_min",
    "floor_margin_ratio",
    "floor_still_min",
    "non_bedroom_still_min",
    "daytime_still_min",
  ],
  fall: [
    "score_threshold",
    "high_score_threshold",
    "clip_before_sec",
    "time_context_weight",
    "hip_drop_window_sec",
    "hip_drop_ratio",
    "torso_change_deg",
    "torso_change_window_sec",
    "still_after_lying_sec",
    "weight_hip_drop",
    "weight_torso_change",
    "weight_box_flip",
    "weight_still",
  ],
  posture: ["standing_torso_deg", "standing_thigh_ratio", "vote_window_sec", "min_landmark_confidence"],
  alert: ["still_confirm_sec", "recovery_hold_sec"],
  device: [
    "heartbeat_interval_sec",
    "landmark_batch_interval_min",
    "inference_fps",
    "thermal_fps_steps",
    "clock_skew_max_sec",
    "config_poll_min",
    "dark_luma_threshold",
    "dark_confirm_sec",
    "state_poll_sec",
    "state_poll_incident_sec",
    "incident_unreachable_stop_min",
  ],
  incident: ["skeleton_stream_fps"],
  shadow: ["record_threshold", "record_min_interval_sec", "record_max_per_day", "model_sha256"],
} as const satisfies { [S in keyof DetectionConfig]?: readonly (keyof DetectionConfig[S])[] };

type DetectorSection = keyof typeof DETECTOR_KEYS;

/** 한 버전의 감지 값. `{ 구역: { 키: 값 } }`, 이름은 설정 파일 그대로입니다. DB `detection_config_versions.values`에 이 모양으로 둡니다. */
export type DetectorValues = Record<DetectorSection, Record<string, unknown>>;

export function pickDetectorValues(config: DetectionConfig): DetectorValues {
  const picked: Record<string, Record<string, unknown>> = {};
  for (const [section, keys] of Object.entries(DETECTOR_KEYS) as [DetectorSection, readonly string[]][]) {
    const values = config[section] as Record<string, unknown>;
    picked[section] = Object.fromEntries(keys.map((key) => [key, values[key]]));
  }
  return picked as DetectorValues;
}

const camel = (key: string) => key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** 응답의 `detection`. 계약으로 한 번 더 검사해 빠진 값이 있으면 응답을 만들지 않습니다(감지 앱에 기본값이 없음). */
export function deviceConfigDetection(values: DetectorValues): DeviceConfigDetection {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [section, entries] of Object.entries(values)) {
    out[camel(section)] = Object.fromEntries(Object.entries(entries as Record<string, unknown>).map(([key, value]) => [camel(key), value]));
  }
  return DeviceConfigDetection.parse(out);
}

/** 키를 정렬한 JSON. 같은 값이면 같은 글자가 나와 버전이 같습니다. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 감지 값으로 만든 설정 버전(SHA-256 앞 12자). */
export function configVersionOf(values: DetectorValues): string {
  return createHash("sha256").update(stableJson(values)).digest("hex").slice(0, 12);
}

export interface ConfigVersionEntry {
  configVersion: string;
  values: DetectorValues;
}

export interface DetectionConfigVersions {
  profile: DetectionProfile;
  current: ConfigVersionEntry;
  /** 보관한 직전 버전. 처음 켠 DB면 null */
  previous: { configVersion: string; values: unknown } | null;
  /** 지금·직전 버전의 `fall.*`. 그 밖의 버전은 null(→ `CONFIG_VERSION_UNKNOWN`) */
  resolveFallConfig: FallConfigResolver;
}

/** 보관 값에서 `fall.*`을 다시 읽습니다. 모양이 맞지 않으면(설정 키가 바뀐 뒤의 옛 행) null. */
export function fallConfigOfStored(values: unknown): FallConfig | null {
  const fall = typeof values === "object" && values !== null ? (values as { fall?: unknown }).fall : undefined;
  const parsed = fallConfigSchema.safeParse(fall);
  return parsed.success ? parsed.data : null;
}

export function fallConfigResolverOf(current: { configVersion: string; fall: FallConfig }, previous: { configVersion: string; values: unknown } | null): FallConfigResolver {
  const previousFall = previous ? fallConfigOfStored(previous.values) : null;
  return (configVersion) => {
    if (configVersion === current.configVersion) return current.fall;
    if (previous && previousFall && configVersion === previous.configVersion) return previousFall;
    return null;
  };
}

type Db = NodePgDatabase<typeof schema>;
const { detectionConfigVersions } = schema;

/**
 * 서버가 켜질 때 부릅니다. 지금 버전 행을 넣거나(`activated_at` = DB 시각) 고치고, 직전 버전을 읽어 점수 재계산 함수를 만듭니다.
 * 직전 버전은 켜질 때 한 번 읽습니다(배포 중 서로 다른 버전의 서버가 함께 도는 동안의 차이는 PR 본문).
 */
export async function activateDetectionConfig(db: Db, applied: AppliedConfig): Promise<DetectionConfigVersions> {
  const values = pickDetectorValues(applied.config);
  const configVersion = configVersionOf(values);
  await db
    .insert(detectionConfigVersions)
    .values({ configVersion, profile: applied.profile, values, activatedAt: sql`now()` })
    .onConflictDoUpdate({
      target: detectionConfigVersions.configVersion,
      set: { profile: applied.profile, values, activatedAt: sql`now()` },
    });
  const previous = await findPreviousConfigVersion(db, configVersion);
  return {
    profile: applied.profile,
    current: { configVersion, values },
    previous,
    resolveFallConfig: fallConfigResolverOf({ configVersion, fall: applied.config.fall }, previous),
  };
}

/** 지금 버전이 아닌 것 중 가장 늦게 켜진 버전. */
export async function findPreviousConfigVersion(db: Db, currentVersion: string): Promise<{ configVersion: string; values: unknown } | null> {
  const [row] = await db
    .select({ configVersion: detectionConfigVersions.configVersion, values: detectionConfigVersions.values })
    .from(detectionConfigVersions)
    .where(ne(detectionConfigVersions.configVersion, currentVersion))
    .orderBy(desc(detectionConfigVersions.activatedAt))
    .limit(1);
  return row ?? null;
}

/** 보관한 버전의 감지 값(지금·직전이 아니어도 보관에 있으면). 없으면 null. */
export async function findConfigVersionValues(db: Db, configVersion: string): Promise<unknown> {
  const [row] = await db
    .select({ values: detectionConfigVersions.values })
    .from(detectionConfigVersions)
    .where(eq(detectionConfigVersions.configVersion, configVersion))
    .limit(1);
  return row?.values ?? null;
}

/** 응답을 만드는 데 쓰는 기기·대상자 값. 대상자 이름·주소는 읽지 않습니다. */
export interface DeviceConfigFacts {
  location: DeviceConfigResponse["device"]["location"];
  label: string;
  /** DB numeric은 문자열로 옵니다. */
  floorLineY: string | number | null;
  isDemoModeAllowed: boolean;
  /** DB time `HH:mm:ss` */
  sleepStart: string;
  sleepEnd: string;
  liveVideoConsentedAt: Date | null;
}

/** `GET /devices/{deviceId}/config`의 `data`. 허용 목록으로만 만들고 계약으로 검사합니다. */
export function buildDeviceConfigResponse(versions: Pick<DetectionConfigVersions, "profile" | "current">, minSupportedAppVersion: string | null, facts: DeviceConfigFacts): DeviceConfigResponse {
  return DeviceConfigResponse.parse({
    configVersion: versions.current.configVersion,
    profile: versions.profile,
    minSupportedAppVersion,
    device: {
      location: facts.location,
      label: facts.label,
      floorLineY: facts.floorLineY === null ? null : Number(facts.floorLineY),
      isDemoModeAllowed: facts.isDemoModeAllowed,
    },
    recipient: {
      sleepStart: facts.sleepStart.slice(0, 5),
      sleepEnd: facts.sleepEnd.slice(0, 5),
      isLiveVideoConsented: facts.liveVideoConsentedAt !== null,
    },
    detection: deviceConfigDetection(versions.current.values),
  });
}
