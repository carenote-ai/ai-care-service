// 설정값 조회(`AD-080`, 이슈 #198)와 검증용 영상 분석(`AD-090`, 아직 호출 없음) 호출. 이 화면을 연결하는 PR이 이 파일의 인터페이스와 구현만 고칩니다.
// 인터페이스에 메서드를 더하고, `createSettingsApi`가 돌려주는 객체에 구현을 더하세요. `api/index.ts`는 고치지 않습니다.
import { DetectionSettingsResponse } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface SettingsApi {
  /**
   * `GET /settings/detection` (관리자, 읽기 전용). 현재 프로필과 그 프로필을 적용한 설정값입니다.
   * 서버는 부를 때마다 감사 로그(`ADMIN_SETTINGS_VIEWED`)를 남깁니다. 값을 바꾸는 호출은 없습니다(명세 02 F-ADM-04).
   */
  getDetectionSettings(): Promise<DetectionSettingsResponse>;
}

export function createSettingsApi({ authed }: ApiHttp): SettingsApi {
  return {
    async getDetectionSettings() {
      const data = await authed.request<unknown>("GET", "/settings/detection");
      // 화면은 계약에 있는 칸만 씁니다. 서버가 칸을 더 보내도 들고 있지 않습니다.
      const { profile, items } = parsed(DetectionSettingsResponse, data);
      return { profile, items: items.map(({ key, value }) => ({ key, value })) };
    },
  };
}
