import { createHash } from "node:crypto";
import { DeviceConfigDetection, DeviceConfigResponse, type DetectionProfile, type RecipientStatus } from "@ai-care/contracts";
import { applyFallSensitivityPreset, fallConfigSchema, type AppliedConfig, type DetectionConfig, type FallSensitivityPresetName } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { desc, eq, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AsyncFallConfigResolver, FallConfig, FallConfigResolver } from "./fall-verification.js";

// 감지 설정값 배포와 설정 버전 보관 (명세 02 F-DEV-06, 06장 3-9, 03 F-DET-03 5번, 이슈 #95).
// - 감지 값은 `config/detection.yaml`에서 현재 프로필을 합친 값 중 감지 폰이 쓰는 키만 고른 것입니다(허용 목록 `DETECTOR_KEYS`).
// - 설정 버전은 그 감지 값으로 만든 해시입니다. 값이 같으면 버전도 같고, 감지 값이 아닌 키(보고서·인증 등)를 바꿔도 버전은 그대로입니다.
//   버전 글자 형식은 명세가 예시("2026-12-01.1")만 두어 이 파일에서 정했습니다(`[제안]`, PR 본문).
// - 서버는 켜질 때 지금 버전을 `detection_config_versions`에 넣고, 지금 버전이 아닌 것 중 가장 늦게 켜진 버전을 직전 버전으로 씁니다.
// - 낙상 감지 민감도(#673, 부록 B 327번): 감지 값 = 파일 값(`common` + 프로필)에서 관리자가 고른 묶음(`fall_sensitivity_settings`)의
//   일곱 키를 덮은 값입니다. 묶음은 다른 API 파드에서 바뀔 수 있어 한 파드의 메모리에 두지 않고, 감지 설정 응답을 만들 때마다 DB에서 읽습니다.
//   재계산은 지금·직전 버전에 없으면 DB 보관의 어느 버전이든 찾습니다(`withStoredFallConfigs`).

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
    "clip_after_sec",
    "time_context_weight",
    "hip_drop_window_sec",
    "hip_drop_ratio",
    "torso_change_deg",
    "torso_change_window_sec",
    "still_after_lying_sec",
    "require_lying",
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
    "high_temp_c",
    "camera_fail_min",
    "state_poll_sec",
    "state_poll_incident_sec",
    "incident_unreachable_stop_min",
  ],
  incident: ["skeleton_stream_fps"],
  /** 영상 송출 화질(03 F-LIVE-03 7번, 부록 B 365번, #1019). 감지 앱은 칸이 없으면 640·480·15로 보냅니다. */
  live: ["video_width", "video_height", "video_fps", "stream_resume_hold_sec"],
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
  /** 켜질 때의 버전(그때 저장된 민감도 묶음을 덮은 값). 묶음 밖의 값(섀도 모델 해시 등)은 요청 때 버전과 같습니다. */
  current: ConfigVersionEntry;
  /** 보관한 직전 버전. 처음 켠 DB면 null */
  previous: { configVersion: string; values: unknown } | null;
  /**
   * 그 버전의 `fall.*`. 지금·직전 버전은 메모리에서, 그 밖의 버전은 DB 보관에서 찾습니다. 보관에도 없으면 null(→ `CONFIG_VERSION_UNKNOWN`).
   * 시험에서 지금·직전 버전은 바로(동기로) 돌려줍니다.
   */
  resolveFallConfig: AsyncFallConfigResolver;
  /**
   * 요청 때의 지금 버전: 저장된 민감도 묶음을 DB에서 읽어 파일 값에 덮고, 그 버전이 보관에 없으면 넣습니다(06장 3-9, #673).
   * API 파드가 여러 개여도 다른 파드에서 바꾼 묶음이 바로 반영됩니다.
   */
  currentVersion(): Promise<ConfigVersionEntry>;
}

/**
 * 보관 값에서 `fall.*`을 다시 읽습니다. 모양이 맞지 않으면(설정 키가 바뀐 뒤의 옛 행) null.
 * `require_lying`(#673)을 더하기 전의 행은 그 칸이 없으므로 `true`(지금 동작)로 읽습니다. 감지 앱도 칸이 없으면 `true`로 읽습니다(06장 3-9).
 * `clip_after_sec`(#785)을 더하기 전의 행은 0(직전만 담던 동작)으로 읽습니다. 감지 앱도 칸이 없으면 0으로 읽습니다.
 */
export function fallConfigOfStored(values: unknown): FallConfig | null {
  const fall = typeof values === "object" && values !== null ? (values as { fall?: unknown }).fall : undefined;
  const withDefaults =
    typeof fall === "object" && fall !== null
      ? { ...("require_lying" in fall ? {} : { require_lying: true }), ...("clip_after_sec" in fall ? {} : { clip_after_sec: 0 }), ...fall }
      : fall;
  const parsed = fallConfigSchema.safeParse(withDefaults);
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

/**
 * 지금·직전 버전(메모리)에 없으면 DB 보관에서 그 버전의 값을 찾습니다(03 F-DET-03 4번, 부록 B 327번, #673).
 * 관리자가 민감도를 여러 번 바꾸면 버전이 짧은 시간에 여럿 생겨, 설정을 아직 다시 받지 않은 감지 폰의 이벤트가 두 버전 밖으로 밀릴 수 있기 때문입니다.
 * 버전은 감지 값의 해시라 같은 버전의 값은 바뀌지 않으므로 찾은 값은 메모리에 둡니다. 찾지 못한 버전은 두지 않습니다(다른 파드가 곧 넣을 수 있음).
 */
export function withStoredFallConfigs(base: FallConfigResolver, findStored: (configVersion: string) => Promise<unknown>): AsyncFallConfigResolver {
  const found = new Map<string, FallConfig>();
  return (configVersion) => {
    const known = base(configVersion) ?? found.get(configVersion);
    if (known) return known;
    return findStored(configVersion).then((values) => {
      const fall = fallConfigOfStored(values);
      if (fall) found.set(configVersion, fall);
      return fall;
    });
  };
}

type Db = NodePgDatabase<typeof schema>;
const { detectionConfigVersions, fallSensitivitySettings } = schema;

/** 관리자가 고른 낙상 감지 민감도(07장 4-8). 줄이 없으면 처음 값(`fall_sensitivity.default_preset`)이고 바꾼 사람·시각은 null입니다. */
export interface FallSensitivityState {
  preset: FallSensitivityPresetName;
  updatedBy: string | null;
  updatedAt: Date | null;
}

/** 저장된 묶음을 읽습니다. 트랜잭션 안에서도 부를 수 있게 DB를 받습니다. */
export async function readFallSensitivity(db: Pick<Db, "select">, config: Pick<DetectionConfig, "fall_sensitivity">): Promise<FallSensitivityState> {
  const [row] = await db
    .select({ preset: fallSensitivitySettings.preset, updatedBy: fallSensitivitySettings.updatedBy, updatedAt: fallSensitivitySettings.updatedAt })
    .from(fallSensitivitySettings)
    .limit(1);
  return row ?? { preset: config.fall_sensitivity.default_preset, updatedBy: null, updatedAt: null };
}

/** 고른 묶음을 덮은 감지 값과 그 설정 버전. */
export function configVersionEntryFor(config: DetectionConfig, preset: FallSensitivityPresetName): ConfigVersionEntry {
  const values = pickDetectorValues(applyFallSensitivityPreset(config, preset));
  return { configVersion: configVersionOf(values), values };
}

/**
 * 버전 행이 없을 때만 넣습니다(있으면 그대로, 06장 3-12). 켜진 시각은 넣는 때의 DB 시각입니다.
 * 관리자 저장(같은 트랜잭션)과 감지 설정 응답(다른 파드가 바꾼 묶음, 배포 중 서로 다른 설정 파일)이 부릅니다.
 * 전에 쓴 묶음으로 돌아가도 이미 있는 행의 `activated_at`은 그대로입니다. 그래서 서버가 다시 켜질 때
 * `findPreviousConfigVersion`이 고르는 "직전 버전"이 실제 직전과 다를 수 있습니다. 점수 재계산은
 * `withStoredFallConfigs`가 보관한 모든 버전에서 찾으므로 결과는 같습니다.
 */
export async function keepConfigVersion(db: Pick<Db, "insert">, profile: DetectionProfile, entry: ConfigVersionEntry): Promise<void> {
  await db
    .insert(detectionConfigVersions)
    .values({ configVersion: entry.configVersion, profile, values: entry.values, activatedAt: sql`now()` })
    .onConflictDoNothing({ target: detectionConfigVersions.configVersion });
}

/**
 * 서버가 켜질 때 부릅니다. 지금 버전 행을 넣거나(`activated_at` = DB 시각) 고치고, 직전 버전을 읽어 점수 재계산 함수를 만듭니다.
 * 직전 버전은 켜질 때 한 번 읽습니다(배포 중 서로 다른 버전의 서버가 함께 도는 동안의 차이는 PR 본문).
 */
export async function activateDetectionConfig(db: Db, applied: AppliedConfig): Promise<DetectionConfigVersions> {
  const sensitivity = await readFallSensitivity(db, applied.config);
  const effective = applyFallSensitivityPreset(applied.config, sensitivity.preset);
  const values = pickDetectorValues(effective);
  const configVersion = configVersionOf(values);
  await db
    .insert(detectionConfigVersions)
    .values({ configVersion, profile: applied.profile, values, activatedAt: sql`now()` })
    .onConflictDoUpdate({
      target: detectionConfigVersions.configVersion,
      set: { profile: applied.profile, values, activatedAt: sql`now()` },
    });
  const previous = await findPreviousConfigVersion(db, configVersion);
  // 이 파드가 보관에 있다고 아는 버전. 요청마다 버전 행을 쓰지 않으려는 것입니다(없을 때만 한 번 넣음).
  const kept = new Set<string>([configVersion]);
  return {
    profile: applied.profile,
    current: { configVersion, values },
    previous,
    resolveFallConfig: withStoredFallConfigs(fallConfigResolverOf({ configVersion, fall: effective.fall }, previous), (version) => findConfigVersionValues(db, version)),
    async currentVersion() {
      const { preset } = await readFallSensitivity(db, applied.config);
      const entry = configVersionEntryFor(applied.config, preset);
      if (!kept.has(entry.configVersion)) {
        await keepConfigVersion(db, applied.profile, entry);
        kept.add(entry.configVersion);
      }
      return entry;
    },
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
  /** 대상자 운영 상태. 감지 앱이 `ACTIVE`가 아니면 `DT-040`에 "운영 준비 중"을 보입니다(F-DEV-06 2번, 부록 B 356번, #958). */
  recipientStatus: RecipientStatus;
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
      status: facts.recipientStatus,
    },
    detection: deviceConfigDetection(versions.current.values),
  });
}
