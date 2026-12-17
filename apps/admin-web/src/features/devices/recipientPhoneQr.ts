import { RecipientRegistrationQrPayload } from "@ai-care/contracts";
import { registrationServerUrl } from "./qrPayload.js";

/**
 * 대상자 폰 등록 QR에 넣는 글자(JSON). 종류(`RECIPIENT_PHONE`), 서버 주소, 등록 코드만 넣습니다. 대상자 이름·주소·번호는 넣지 않습니다.
 * contracts의 QR 형식에 맞지 않으면(https 출처가 아님 등) `null`입니다. 부르는 쪽은 QR 대신 안내를 보입니다.
 */
export function recipientPhoneQrText(code: string, serverUrl: string = registrationServerUrl()): string | null {
  const payload = RecipientRegistrationQrPayload.safeParse({ kind: "RECIPIENT_PHONE", serverUrl, code });
  return payload.success ? JSON.stringify(payload.data) : null;
}
