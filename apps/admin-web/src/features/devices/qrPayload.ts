import type { DeviceRegistrationQrPayload } from "@ai-care/contracts";
import { API_BASE_URL } from "../../config/env.js";

/**
 * 등록 QR에 넣는 글자(JSON). 서버 주소와 등록 코드만 넣습니다. 대상자 이름·주소·번호와 위치 라벨은 넣지 않습니다(F-DEV-01 완료 조건).
 * 서버 주소는 이 화면이 부르는 API의 출처입니다(기본은 관리자 웹과 같은 출처, `config/env.ts`). 경로(`/api/v1`)는 넣지 않습니다.
 */
export function registrationQrText(code: string, apiBaseUrl: string = API_BASE_URL, pageOrigin: string = window.location.origin): string {
  const payload: DeviceRegistrationQrPayload = { serverUrl: new URL(apiBaseUrl, pageOrigin).origin, code };
  return JSON.stringify(payload);
}
