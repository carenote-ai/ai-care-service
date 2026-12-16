import type { BadgeTone } from "@ai-care/ui";
import type { CameraLocation, DeviceConnectionState, DeviceOfflineReason, DeviceStatus, DeviceWarningKind } from "@ai-care/contracts";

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

/**
 * 기기 연결 상태(F-DEV-04, 이슈 #121). 판정은 서버(`health.connection`·`offlineReason`)가 하고 화면은 이름만 붙입니다.
 * 끊김은 이유와 상관없이 "주의"로 보여 주고(F-DEV-04 4번), 이유는 그 옆에 따로 적습니다. 인증 실패는 "인증 실패"로 구분합니다.
 */
export const DEVICE_CONNECTION: Record<DeviceConnectionState, { label: string; tone: BadgeTone }> = {
  ONLINE: { label: "온라인", tone: "success" },
  OFFLINE: { label: "주의", tone: "warning" },
};

/** 끊김의 이유. `CAMERA_FAILED`는 heartbeat는 오지만 카메라를 열지 못해 끊김과 같게 다루는 경우입니다. */
export const DEVICE_OFFLINE_REASON: Record<DeviceOfflineReason, string> = {
  NO_HEARTBEAT: "끊김",
  CAMERA_FAILED: "카메라 오류",
  AUTH_FAILED: "인증 실패",
};

/**
 * 기기 목록의 경고 이름(명세 05장 `AD-050`, 02 F-DEV-04·F-DEV-06 4번).
 * `OFFLINE_ESCALATED`는 명세에서 "끊김 30분"이지만, 30분은 설정값(`device.offline_escalate_min`)이라 화면 글에 숫자를 넣지 않습니다.
 */
export const DEVICE_WARNING_LABEL: Record<DeviceWarningKind, string> = {
  LOW_BATTERY: "배터리 부족",
  HIGH_TEMPERATURE: "온도 높음",
  TOO_DARK: "감지 불가(어두움)",
  CLOCK_SKEW: "시계 틀림",
  OFFLINE_ESCALATED: "오래 끊김",
  FALL_EVENT_REJECTED: "낙상 기록 거부",
  CONFIG_STALE: "설정 오래됨",
  APP_VERSION_BELOW_MIN: "최소 버전 미달",
};
