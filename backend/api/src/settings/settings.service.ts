import { DetectionSettingsResponse, type DetectionSettingItem } from "@ai-care/contracts";
import { appErrorOf, applyFallSensitivityPreset, createAuditLog, type AppliedConfig } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "../auth/access.js";
import { readFallSensitivity } from "../devices/device-config.js";

// 설정값 조회 `GET /settings/detection` (명세 02 F-ADM-04, 06장 2-6, 01장 5, 이슈 #198).
// - 기동 때 읽은 `config/detection.yaml`의 프로필 이름과 그 프로필을 적용한 값만 돌려줍니다. 읽기 전용이고 값을 바꾸는 함수는 없습니다.
// - 관리자가 고른 낙상 감지 민감도 묶음(#673)은 요청마다 DB에서 읽어 일곱 키를 덮습니다. 감지 기기가 받는 값과 같게 보이려는 것입니다.
//   묶음별 값(`fall_sensitivity.presets.*`)은 이 표에 싣지 않고 `GET /settings/fall-sensitivity`가 보입니다(같은 화면의 민감도 구역).
// - 응답은 설정 로더가 검사한 설정(`DetectionConfig`)에서만 만듭니다. 환경변수(`process.env`)와 비밀값(키·웹훅 주소·ARN)은 읽지 않습니다.
// - 조회는 감사 로그 `ADMIN_SETTINGS_VIEWED`(F-OPS-05 "관리자: 설정 조회")로 남깁니다. 저장에 실패하면 값을 돌려주지 않습니다
//   (비상 기록은 사건 대응 화면 동작에만 쓰므로 관리자 화면 동작은 쓰지 않습니다, #81).

export interface SettingsDeps {
  db: NodePgDatabase<typeof schema>;
  /** 기동 때 읽은 설정과 적용된 프로필 이름. 요청마다 파일을 다시 읽지 않습니다. */
  applied: AppliedConfig;
}

/**
 * 설정을 `구역.키` 줄의 목록으로 폅니다. 순서는 설정 로더의 구역·키 순서입니다.
 * 값이 숫자·문자열·불리언·숫자 목록·`null`이 아닌 키가 생기면 contracts 검사(`DetectionSettingsResponse`)에서 걸립니다.
 */
export function settingItemsOf(config: AppliedConfig["config"]): DetectionSettingItem[] {
  const items: DetectionSettingItem[] = [];
  for (const [section, values] of Object.entries(config)) {
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      // 묶음별 값은 민감도 API(06장 3-12)가 보입니다. 객체 값이라 이 표의 값 형식에도 맞지 않습니다.
      if (section === "fall_sensitivity" && key === "presets") continue;
      items.push({ key: `${section}.${key}`, value: value as DetectionSettingItem["value"] });
    }
  }
  return items;
}

/** 프로필 이름과 설정값 줄. 형식이 맞지 않으면 던집니다(서버 실수이므로 500). */
export function detectionSettingsOf(applied: AppliedConfig): DetectionSettingsResponse {
  const parsed = DetectionSettingsResponse.parse({ profile: applied.profile, items: settingItemsOf(applied.config) });
  // 허용 목록: 계약에 있는 칸만 다시 골라 담습니다.
  return { profile: parsed.profile, items: parsed.items.map(({ key, value }) => ({ key, value })) };
}

export interface SettingsService {
  view(user: AuthUser, traceId: string): Promise<DetectionSettingsResponse>;
}

/**
 * 기동 때 한 번 계산해 설정에 계약 밖의 값 형식이 있으면 던집니다(요청마다 500이 나지 않게 기동에서 드러냄).
 * 응답은 요청마다 저장된 민감도 묶음을 덮어 만듭니다(#673). 묶음이 덮는 일곱 키는 형식이 그대로라 계약에 맞습니다.
 */
export function createSettingsService(deps: SettingsDeps): SettingsService {
  detectionSettingsOf(deps.applied);
  const audit = createAuditLog({ store: createAuditStore(deps.db) });
  return {
    async view(user, traceId) {
      // 라우터의 역할 확인에 더해 서비스 계층에서도 확인합니다. 관리자가 아니면 감사 로그도 남기지 않습니다.
      if (user.role !== "ADMIN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const { preset } = await readFallSensitivity(deps.db, deps.applied.config);
      const data = detectionSettingsOf({ ...deps.applied, config: applyFallSensitivityPreset(deps.applied.config, preset) });
      // 대상 ID가 없는 동작입니다(대상 종류 `SETTINGS`). 값은 남기지 않고 프로필 이름과 줄 수만 남깁니다.
      await audit.record({
        action: "ADMIN_SETTINGS_VIEWED",
        actor: { type: "USER", id: user.userId },
        result: "SUCCESS",
        detail: { profile: data.profile, itemCount: data.items.length },
        traceId,
      });
      return data;
    },
  };
}
