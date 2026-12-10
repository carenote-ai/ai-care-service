import { DeviceRegistrationQrPayload } from "@ai-care/contracts";
import { API_BASE_URL } from "../../config/env.js";

/**
 * 등록 QR에 넣을 서버 주소. 이 화면이 부르는 API의 출처입니다(기본은 관리자 웹과 같은 출처, `config/env.ts`). 경로(`/api/v1`)는 넣지 않습니다.
 */
export function registrationServerUrl(apiBaseUrl: string = API_BASE_URL, pageOrigin: string = window.location.origin): string {
  return new URL(apiBaseUrl, pageOrigin).origin;
}

/**
 * 이 서버 주소로 등록 QR을 만들 수 있는지. contracts의 QR 형식(`DeviceRegistrationQrPayload`)은 https 출처만 받습니다.
 * `http://localhost`처럼 감지 폰이 닿지 못하거나 평문으로 등록 코드를 보내게 되는 주소면 QR을 만들지 않습니다.
 */
export function canMakeRegistrationQr(serverUrl: string = registrationServerUrl()): boolean {
  return DeviceRegistrationQrPayload.shape.serverUrl.safeParse(serverUrl).success;
}

/**
 * 등록 QR에 넣는 글자(JSON). 서버 주소와 등록 코드만 넣습니다. 대상자 이름·주소·번호와 위치 라벨은 넣지 않습니다(F-DEV-01 완료 조건).
 * contracts의 QR 형식에 맞지 않으면(https 출처가 아님 등) `null`입니다. 부르는 쪽은 QR 대신 안내를 보입니다.
 */
export function registrationQrText(code: string, serverUrl: string = registrationServerUrl()): string | null {
  const payload = DeviceRegistrationQrPayload.safeParse({ serverUrl, code });
  return payload.success ? JSON.stringify(payload.data) : null;
}
