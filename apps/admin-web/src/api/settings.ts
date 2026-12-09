// 설정값 조회(`AD-080`)와 검증용 영상 분석(`AD-090`) 호출을 둘 자리입니다(아직 호출 없음). 이 화면을 연결하는 PR이 이 파일의 인터페이스와 구현만 고칩니다.
// 인터페이스에 메서드를 더하고, `createSettingsApi`가 돌려주는 객체에 구현을 더하세요. `api/index.ts`는 고치지 않습니다.
import type { ApiHttp } from "./shared.js";

/** 메서드가 생기면 `Record<never, never>`를 `interface SettingsApi { … }`로 바꿉니다. */
export type SettingsApi = Record<never, never>;

export function createSettingsApi(_http: ApiHttp): SettingsApi {
  return {};
}
