import type { CameraLocation } from "@ai-care/contracts";
import { DeviceRegistrationDialog } from "@ai-care/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, isInaccessible } from "../../api/index.js";
import { canMakeRegistrationQr, registrationQrText } from "../../features/recipient/qrPayload.js";
import { LOCATION_LABEL } from "../../features/recipient/view.js";
import { useServices } from "../../session/SessionProvider.js";

/** 표시 이름 글자 수. contracts `DeviceLabel`의 최대값과 같습니다. */
const DEVICE_LABEL_MAX = 30;
const LOCATION_OPTIONS = (Object.keys(LOCATION_LABEL) as CameraLocation[]).map((value) => ({ value, label: LOCATION_LABEL[value] }));

function errorText(error: unknown): string {
  if (isInaccessible(error)) return "담당 대상자의 기기만 추가할 수 있습니다.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** `ST-040` "기기 추가"(F-DEV-01). 창은 관리자 웹 `AD-043`과 같은 것입니다. 닫으면 기기 목록을 다시 읽습니다. */
export function DeviceAddDialog({ recipientId, onClose }: { recipientId: string; onClose: () => void }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const [canMakeQr] = useState(() => canMakeRegistrationQr());
  return (
    <DeviceRegistrationDialog<CameraLocation>
      onClose={() => {
        void queryClient.invalidateQueries({ queryKey: ["recipients"] });
        onClose();
      }}
      locationOptions={LOCATION_OPTIONS}
      labelMax={DEVICE_LABEL_MAX}
      canMakeQr={canMakeQr}
      issueCode={(body) => api.issueDeviceRegistrationCode(recipientId, body)}
      getCodeStatus={(codeId) => api.getDeviceRegistrationCodeStatus(codeId)}
      qrText={registrationQrText}
      errorText={errorText}
      blockedText="등록 QR에는 https 서버 주소만 넣을 수 있습니다. 지금 이 앱의 서버 주소가 https가 아닙니다. https 주소로 열어 주세요."
    />
  );
}
