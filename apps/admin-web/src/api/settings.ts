// 설정값 조회(`AD-080`, 이슈 #198), 낙상 감지 민감도 고르기(`AD-080`, 이슈 #673), LLM 모델 별칭 고르기(`AD-080`, 이슈 #417)와 검증용 영상 분석(`AD-090`, 이슈 #195) 호출.
// 인터페이스에 메서드를 더하고, `createSettingsApi`가 돌려주는 객체에 구현을 더하세요. `api/index.ts`는 고치지 않습니다.
import {
  DetectionSettingsResponse,
  FallSensitivityResponse,
  LlmModelSettingsResponse,
  LlmModelTaskSetting,
  TestAnalysisResponse,
  type FallSensitivityPreset,
  type LlmTask,
  type TestAnalysisRequest,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface SettingsApi {
  /**
   * `GET /settings/detection` (관리자, 읽기 전용). 현재 프로필과 그 프로필에 고른 낙상 감지 민감도 묶음을 덮은 설정값입니다.
   * 서버는 부를 때마다 감사 로그(`ADMIN_SETTINGS_VIEWED`)를 남깁니다. 이 값을 바꾸는 호출은 없습니다(명세 02 F-ADM-04).
   */
  getDetectionSettings(): Promise<DetectionSettingsResponse>;
  /** `GET /settings/fall-sensitivity` (관리자). 지금 묶음과 묶음별 값(06장 3-12). 감사 로그 `ADMIN_SETTINGS_VIEWED`. */
  getFallSensitivity(): Promise<FallSensitivityResponse>;
  /** `PUT /settings/fall-sensitivity` (관리자). 묶음 이름만 보냅니다. 응답은 조회와 같습니다. 감사 로그 `ADMIN_FALL_SENSITIVITY_CHANGED`. */
  updateFallSensitivity(preset: FallSensitivityPreset): Promise<FallSensitivityResponse>;
  /** `GET /settings/llm-models` (관리자). 작업마다 지금 쓰는 모델 별칭과 허용 목록(06장 3-10). 별칭만 오고 주소·키는 오지 않습니다. 감사 로그 `ADMIN_SETTINGS_VIEWED`. */
  getLlmModels(): Promise<LlmModelSettingsResponse>;
  /** `PUT /settings/llm-models/{task}` (관리자). `null`이면 처음 값으로 되돌립니다. 응답은 그 작업의 한 줄입니다. 감사 로그 `ADMIN_LLM_MODEL_CHANGED`. */
  updateLlmModel(task: LlmTask, modelAlias: string | null): Promise<LlmModelTaskSetting>;
  /** `POST /test-analyses` (관리자, `AD-090`). 브라우저가 뽑은 좌표와 정답을 보내 서버 판정과 정탐·오탐을 받습니다. 원본 영상은 보내지 않고 서버는 저장하지 않습니다(06장 3-13). */
  analyzeTestVideo(request: TestAnalysisRequest): Promise<TestAnalysisResponse>;
}

/** 화면은 계약에 있는 칸만 씁니다. 서버가 칸을 더 보내도 들고 있지 않습니다. */
function fallSensitivityOf(data: unknown): FallSensitivityResponse {
  const { preset, defaultPreset, isDefault, presets, updatedBy, updatedAt } = parsed(FallSensitivityResponse, data);
  return { preset, defaultPreset, isDefault, presets, updatedBy, updatedAt };
}

/** 화면은 계약에 있는 칸만 씁니다. 서버가 칸을 더 보내도 들고 있지 않습니다. */
function llmTaskSettingOf(row: LlmModelTaskSetting): LlmModelTaskSetting {
  const { task, modelAlias, defaultModel, isDefault, updatedAt } = row;
  return { task, modelAlias, defaultModel, isDefault, updatedAt };
}

export function createSettingsApi({ authed }: ApiHttp): SettingsApi {
  return {
    async getDetectionSettings() {
      const data = await authed.request<unknown>("GET", "/settings/detection");
      // 화면은 계약에 있는 칸만 씁니다. 서버가 칸을 더 보내도 들고 있지 않습니다.
      const { profile, items } = parsed(DetectionSettingsResponse, data);
      return { profile, items: items.map(({ key, value }) => ({ key, value })) };
    },
    async getFallSensitivity() {
      return fallSensitivityOf(await authed.request<unknown>("GET", "/settings/fall-sensitivity"));
    },
    async updateFallSensitivity(preset) {
      return fallSensitivityOf(await authed.request<unknown>("PUT", "/settings/fall-sensitivity", { body: { preset } }));
    },
    async getLlmModels() {
      const { allowedModels, tasks } = parsed(LlmModelSettingsResponse, await authed.request<unknown>("GET", "/settings/llm-models"));
      return { allowedModels, tasks: tasks.map(llmTaskSettingOf) };
    },
    async updateLlmModel(task, modelAlias) {
      return llmTaskSettingOf(parsed(LlmModelTaskSetting, await authed.request<unknown>("PUT", `/settings/llm-models/${encodeURIComponent(task)}`, { body: { modelAlias } })));
    },
    async analyzeTestVideo(request) {
      const { result, outcome, score, features, confirmedAtMs, analyzedFrames } = parsed(TestAnalysisResponse, await authed.request<unknown>("POST", "/test-analyses", { body: request }));
      // 화면은 계약에 있는 칸만 씁니다. 서버가 칸을 더 보내도 들고 있지 않습니다.
      return { result, outcome, score, features, confirmedAtMs, analyzedFrames };
    },
  };
}
