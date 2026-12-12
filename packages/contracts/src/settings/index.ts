// 설정값 조회 API의 응답 형식 (명세 02 F-ADM-04, 06장 2-6 `GET /settings/detection`, 01장 5, 이슈 #198).
// 관리자(AD)만 부르고 읽기 전용입니다. 값을 바꾸는 API는 없습니다(값은 Git의 `config/detection.yaml`에서만 바꿉니다).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3). 명세 06장에 응답 예시가 없어 필드 이름은 `[제안]`입니다.
//
// - `items`에는 `config/detection.yaml`에서 현재 프로필을 적용한 값만 싣습니다. 환경변수, 비밀값(키·웹훅 주소·ARN), 다른 프로필의 값은 싣지 않습니다.
// - 키는 설정 파일의 키를 점으로 이은 이름 그대로입니다(예: `alert.read_timeout_sec`). 화면 `AD-080`이 파일과 견줘 볼 수 있게 이름을 바꾸지 않습니다.
import { z } from "zod";
import { DateTime } from "../common.js";
import { LlmTask } from "../enums/index.js";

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

// ── LLM 모델 별칭 (명세 02 F-ADM-04, 06장 2-6·3-10, 부록 B 283~288번, 이슈 #417·#523. 모두 v0.19 `[제안]`) ──
// `GET /settings/llm-models`, `PUT /settings/llm-models/{task}`. 둘 다 관리자(AD)만 부르고, 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
// 앱은 모델의 별칭만 압니다. 응답에 모델의 주소·키·실제 모델 ID를 싣지 않습니다(그런 필드를 두지 않습니다).
// 허용 목록(`allowedModels`)은 환경변수 `LLM_ALLOWED_MODELS`, 처음 값(`defaultModel`)은 `CHAT`이 `LLM_CHAT_MODEL`, 나머지가 `LLM_MODEL`입니다.
// 별칭의 글자 형식(허용 문자·길이)은 명세가 정하지 않아 비어 있지 않은 문자열로만 둡니다. 허용 목록에 있는지는 서버가 보고 없으면 400 `LLM_MODEL_NOT_ALLOWED`입니다.
// 오류: 허용 목록에 없는 별칭 400 `LLM_MODEL_NOT_ALLOWED`, `{task}`가 `LlmTask`가 아니면 400 `VALIDATION_FAILED`, 관리자가 아니면 403 `AUTH_ROLE_FORBIDDEN`.

/** 작업마다 한 줄. `GET`의 `tasks[]`와 `PUT`의 응답이 같은 모양입니다. */
export const LlmModelTaskSetting = z.looseObject({
  task: LlmTask,
  /** 지금 쓰는 별칭. 저장된 값이 없거나 허용 목록에서 빠졌으면 처음 값과 같고 `isDefault`가 참입니다. */
  modelAlias: z.string().min(1),
  /** 그 작업의 처음 값(환경변수). */
  defaultModel: z.string().min(1),
  isDefault: z.boolean(),
  /** 마지막으로 바꾼 시각. 저장된 값이 없으면 `null`. */
  updatedAt: DateTime.nullable(),
});
export type LlmModelTaskSetting = z.infer<typeof LlmModelTaskSetting>;

/** `GET /settings/llm-models`의 `data`. `tasks`는 `LlmTask`의 값마다 한 줄입니다. */
export const LlmModelSettingsResponse = z.looseObject({
  allowedModels: z.array(z.string().min(1)),
  tasks: z.array(LlmModelTaskSetting),
});
export type LlmModelSettingsResponse = z.infer<typeof LlmModelSettingsResponse>;

/** `PUT /settings/llm-models/{task}`의 요청 본문. `null`이면 저장된 값을 지워 처음 값으로 돌립니다. 모르는 필드는 거부합니다(400 `VALIDATION_FAILED`). */
export const LlmModelUpdateRequest = z.strictObject({
  modelAlias: z.string().min(1).nullable(),
});
export type LlmModelUpdateRequest = z.infer<typeof LlmModelUpdateRequest>;

/** `PUT /settings/llm-models/{task}`의 응답 `data`: `tasks`의 한 줄. */
export const LlmModelUpdateResponse = LlmModelTaskSetting;
export type LlmModelUpdateResponse = LlmModelTaskSetting;
