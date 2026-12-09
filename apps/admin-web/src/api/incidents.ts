// 사건·모의 119·발송 실패(`AD-060`~`AD-062`) 호출. 이 화면을 연결하는 PR이 이 파일의 인터페이스와 구현만 고칩니다.
// 인터페이스에 메서드를 더하고, `createIncidentsApi`가 돌려주는 객체에 구현을 더하세요. `api/index.ts`는 고치지 않습니다.
// 경로·본문은 명세 06장과 `@ai-care/contracts`를 따릅니다.
import { MockFallResponse, MockFallTargetsResponse, type MockFallRequest } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface IncidentsApi {
  /** `GET /mock-fall-targets` 모의 낙상 스위치 상태와 고를 수 있는 시뮬레이터 기기(`AD-060` "모의 낙상" 구역, 명세 F-ADM-05, #415). */
  getMockFallTargets(): Promise<MockFallTargetsResponse>;
  /** `POST /mock-falls` 모의 낙상 보내기. 실제 담당자에게 긴급 알림이 갑니다(#415). */
  sendMockFall(request: MockFallRequest): Promise<MockFallResponse>;
}

export function createIncidentsApi({ authed }: ApiHttp): IncidentsApi {
  return {
    async getMockFallTargets() {
      return parsed(MockFallTargetsResponse, await authed.request<unknown>("GET", "/mock-fall-targets"));
    },
    async sendMockFall(request) {
      return parsed(MockFallResponse, await authed.request<unknown>("POST", "/mock-falls", { body: request }));
    },
  };
}
