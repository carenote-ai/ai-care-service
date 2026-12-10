import type { BadgeTone } from "@ai-care/ui";
import type { CameraLocation, DeviceStatus } from "@ai-care/contracts";

/** 위치 라벨의 화면 문구(명세 05장 `AD-043`: 침실·거실·현관·주방·기타) */
export const LOCATION_LABEL: Record<CameraLocation, string> = {
  BEDROOM: "침실",
  LIVING_ROOM: "거실",
  ENTRANCE: "현관",
  KITCHEN: "주방",
  OTHER: "기타",
};

export const LOCATION_OPTIONS = (Object.keys(LOCATION_LABEL) as CameraLocation[]).map((value) => ({ value, label: LOCATION_LABEL[value] }));

/** 기기 토큰 상태. 폐기한 기기는 다시 등록해야 합니다(F-DEV-05). */
export const DEVICE_STATUS: Record<DeviceStatus, { label: string; tone: BadgeTone }> = {
  ACTIVE: { label: "사용 중", tone: "information" },
  REVOKED: { label: "폐기됨", tone: "gray" },
};

/** 표시 이름 글자 수. contracts `DeviceLabel`의 최대값과 같습니다. */
export const DEVICE_LABEL_MAX = 30;
