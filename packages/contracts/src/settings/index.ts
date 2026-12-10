// 설정값 조회 API의 응답 형식 (명세 02 F-ADM-04, 06장 2-6 `GET /settings/detection`, 01장 5, 이슈 #198).
// 관리자(AD)만 부르고 읽기 전용입니다. 값을 바꾸는 API는 없습니다(값은 Git의 `config/detection.yaml`에서만 바꿉니다).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3). 명세 06장에 응답 예시가 없어 필드 이름은 `[제안]`입니다.
//
// - `items`에는 `config/detection.yaml`에서 현재 프로필을 적용한 값만 싣습니다. 환경변수, 비밀값(키·웹훅 주소·ARN), 다른 프로필의 값은 싣지 않습니다.
// - 키는 설정 파일의 키를 점으로 이은 이름 그대로입니다(예: `alert.read_timeout_sec`). 화면 `AD-080`이 파일과 견줘 볼 수 있게 이름을 바꾸지 않습니다.
import { z } from "zod";

/**
 * 설정 프로필. `config/detection.yaml`의 `profile` 값과 같습니다. `operation`은 운영, `demo`는 시연입니다(01장 5).
 * 값 목록이 닫혀 있어, 모르는 프로필이 오면 받는 쪽(화면)은 응답 전체를 버립니다. 프로필을 늘리는 PR은
 * 이 목록, 설정 로더의 `PROFILE_NAMES`(`packages/shared/src/config/schema.ts`), 화면 문구(`AD-080`)를 함께 고칩니다.
 */
export const DetectionProfile = z.enum(["operation", "demo"]);
export type DetectionProfile = z.infer<typeof DetectionProfile>;

/**
 * 설정값 하나. 숫자, 문자열(시각 `"10:00"`·버전), 불리언, 숫자 목록(재시도 간격 등), 비어 있음(`null`) 중 하나입니다.
 * 형식이 닫혀 있습니다. 설정 파일에 문자열 목록이나 객체 값이 생기면 서버가 이 형식에 맞지 않아 응답을 만들지 못하므로,
 * 설정 스키마(`packages/shared/src/config/schema.ts`)에 새 값 형식을 더하는 PR은 이 형식도 함께 고칩니다.
 */
export const DetectionSettingValue = z.union([z.number(), z.string(), z.boolean(), z.array(z.number()), z.null()]);
export type DetectionSettingValue = z.infer<typeof DetectionSettingValue>;

/** 설정값 표의 한 줄. */
export const DetectionSettingItem = z.looseObject({
  /** 설정 파일의 키를 점으로 이은 이름(`구역.키`). 예: `alert.read_timeout_sec` */
  key: z.string().min(1),
  value: DetectionSettingValue,
});
export type DetectionSettingItem = z.infer<typeof DetectionSettingItem>;

/** `GET /settings/detection`의 `data`. `items`는 같은 구역의 키끼리 이어서 싣습니다(순서는 서버의 설정 로더 순서). */
export const DetectionSettingsResponse = z.looseObject({
  profile: DetectionProfile,
  items: z.array(DetectionSettingItem),
});
export type DetectionSettingsResponse = z.infer<typeof DetectionSettingsResponse>;
