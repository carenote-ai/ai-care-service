import { DeviceRegistrationDialog } from "@ai-care/ui";
import type { CameraLocation } from "@ai-care/contracts";
import { useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { DEVICE_LABEL_MAX, LOCATION_OPTIONS } from "../../features/devices/labels.js";
import { canMakeRegistrationQr, registrationQrText } from "../../features/devices/qrPayload.js";
import { useServices } from "../../session/SessionProvider.js";

export { REGISTRATION_POLL_MS } from "@ai-care/ui";

export interface DeviceRegistrationQrDialogProps {
  recipientId: string;
  onClose: () => void;
}

function errorText(error: unknown): string {
  if (isForbidden(error)) return "기기 등록 코드를 만들 권한이 없습니다.";
  if (error instanceof ApiError && error.status === 404) return "없는 대상자입니다.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** `AD-043` 기기 등록 QR 창(명세 05장 9, 02 F-DEV-01, 이슈 #94). 창 자체는 `@ai-care/ui`의 `DeviceRegistrationDialog`입니다. */
export function DeviceRegistrationQrDialog({ recipientId, onClose }: DeviceRegistrationQrDialogProps) {
  const { api } = useServices();
  // 서버 주소는 화면이 떠 있는 동안 바뀌지 않습니다.
  const [canMakeQr] = useState(() => canMakeRegistrationQr());
  return (
    <DeviceRegistrationDialog<CameraLocation>
      onClose={onClose}
      locationOptions={LOCATION_OPTIONS}
      labelMax={DEVICE_LABEL_MAX}
      canMakeQr={canMakeQr}
      issueCode={(body) => api.issueDeviceRegistrationCode(recipientId, body)}
      getCodeStatus={(codeId) => api.getDeviceRegistrationCodeStatus(codeId)}
      qrText={registrationQrText}
      errorText={errorText}
      blockedText="등록 QR에는 https 서버 주소만 넣을 수 있습니다. 지금 관리자 웹의 서버 주소가 https가 아니어서, 감지 폰이 서버에 닿지 못하거나 등록 코드가 암호화되지 않은 채 전송됩니다. https 주소의 관리자 웹에서 다시 열어 주세요."
    />
  );
}
