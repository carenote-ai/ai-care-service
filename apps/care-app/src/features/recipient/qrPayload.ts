// 감지 폰 등록 QR에 넣는 글자 (명세 02 F-DEV-01, `ST-040` "기기 추가"). 관리자 웹 `AD-043`과 같은 규칙입니다.
import { DeviceRegistrationQrPayload, RecipientRegistrationQrPayload } from "@ai-care/contracts";
import { API_BASE_URL } from "../../config/env.js";

/** 등록 QR에 넣을 서버 주소: 이 화면이 부르는 API의 출처(경로 `/api/v1`은 넣지 않음) */
export function registrationServerUrl(apiBaseUrl: string = API_BASE_URL, pageOrigin: string = window.location.origin): string {
  return new URL(apiBaseUrl, pageOrigin).origin;
}

/** contracts의 QR 형식은 https 출처만 받습니다. */
export function canMakeRegistrationQr(serverUrl: string = registrationServerUrl()): boolean {
  return DeviceRegistrationQrPayload.shape.serverUrl.safeParse(serverUrl).success;
}

/** 서버 주소와 등록 코드만 넣습니다. 형식에 맞지 않으면 `null`입니다. */
export function registrationQrText(code: string, serverUrl: string = registrationServerUrl()): string | null {
  const payload = DeviceRegistrationQrPayload.safeParse({ serverUrl, code });
  return payload.success ? JSON.stringify(payload.data) : null;
}

/**
 * 대상자 폰 등록 QR에 넣는 글자(F-AUTH-11, `ST-040` 기기 탭 "대상자 폰" 구역, #958). 관리자 웹 `AD-042` 대상자 폰 탭과 같은 규칙입니다.
 * 종류(`RECIPIENT_PHONE`), 서버 주소, 등록 코드만 넣습니다. 형식에 맞지 않으면 `null`입니다.
 */
export function recipientPhoneQrText(code: string, serverUrl: string = registrationServerUrl()): string | null {
  const payload = RecipientRegistrationQrPayload.safeParse({ kind: "RECIPIENT_PHONE", serverUrl, code });
  return payload.success ? JSON.stringify(payload.data) : null;
}
