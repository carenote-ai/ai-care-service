import { RecipientRegistrationQrPayload } from "@ai-care/contracts";
import { registrationServerUrl } from "./qrPayload.js";

/** 운영 관리자 웹의 호스트 앞부분(`admin.carenote-ai.cloud`). care-app은 이 앞부분이 없는 호스트입니다(infra/SPEC-apps.md 배포 구성). */
const ADMIN_HOST_PREFIX = "admin.";

/**
 * 대상자 폰 등록 QR에 넣을 서버 주소. 대상자 폰(care-app)은 QR의 주소가 자기 서버 출처와 정확히 같아야 등록합니다.
 * 운영은 관리자 웹과 care-app의 호스트가 달라서, API 출처의 호스트가 `admin.`으로 시작하면 그 앞부분을 뺀 출처를 씁니다. 아니면 API 출처 그대로입니다.
 * 명세에 없는 규칙입니다. `[제안]` (이슈 #1116, 보안 확인 전)
 */
export function recipientPhoneServerUrl(apiBaseUrl?: string, pageOrigin?: string): string {
  const url = new URL(registrationServerUrl(apiBaseUrl, pageOrigin));
  if (url.hostname.startsWith(ADMIN_HOST_PREFIX)) url.hostname = url.hostname.slice(ADMIN_HOST_PREFIX.length);
  return url.origin;
}

/**
 * 대상자 폰 등록 QR에 넣는 글자(JSON). 종류(`RECIPIENT_PHONE`), 서버 주소, 등록 코드만 넣습니다. 대상자 이름·주소·번호는 넣지 않습니다.
 * contracts의 QR 형식에 맞지 않으면(https 출처가 아님 등) `null`입니다. 부르는 쪽은 QR 대신 안내를 보입니다.
 */
export function recipientPhoneQrText(code: string, serverUrl: string = recipientPhoneServerUrl()): string | null {
  const payload = RecipientRegistrationQrPayload.safeParse({ kind: "RECIPIENT_PHONE", serverUrl, code });
  return payload.success ? JSON.stringify(payload.data) : null;
}
