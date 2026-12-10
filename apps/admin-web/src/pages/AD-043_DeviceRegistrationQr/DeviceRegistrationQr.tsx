import { RecipientDetail } from "../AD-042_RecipientDetail/RecipientDetail.js";

/**
 * `AD-043` 기기 등록 QR(창)의 주소(`/recipients/:recipientId/devices/new`).
 * 창은 `AD-042` 대상자 상세의 기기 탭 위에 뜨므로, 그 화면을 기기 탭으로 열고 창을 띄웁니다. 창 자체는 `DeviceRegistrationQrDialog`입니다.
 */
export function DeviceRegistrationQr() {
  return <RecipientDetail registeringDevice />;
}
