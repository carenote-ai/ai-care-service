import type { LlmTask as SettingLlmTask } from "@ai-care/contracts";
import { settingTaskOf, type LlmClient } from "./llm.js";

// 관리자가 작업마다 고른 LLM 모델 별칭을 요청에 싣는 감싸개 (명세 02 F-ADM-04 3번, 부록 B 283·289번, 이슈 #417).
// 부를 때마다 `pick`으로 그 작업의 별칭을 읽어 요청의 `model`로 보냅니다. 그래서 바꾼 값은 다음 작업(챗봇은 다음 질문)부터 쓰고,
// 이미 만든 추출·보고서는 다시 만들지 않습니다. 별칭을 고르는 규칙(허용 목록, 처음 값, 대체 알림)은 `llm-models.ts`의 `createLlmModelPicker`입니다.

export function withLlmModelAliases(llm: LlmClient, pick: (task: SettingLlmTask) => Promise<string>): LlmClient {
  return {
    get modelName() {
      return llm.modelName;
    },
    async complete(request) {
      const model = await pick(settingTaskOf(request.task));
      return llm.complete({ ...request, model });
    },
  };
}
