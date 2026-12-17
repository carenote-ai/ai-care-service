// 긴급 알림에 필요한 폰 설정(명세 F-AUTH-06, `CM-040`)을 읽고 여는 곳. 값은 네이티브 플러그인 `CarePermissions`(`android/…/CarePermissionsPlugin.java`)가 줍니다.

/** 폰의 지금 상태. 값이 `true`면 긴급 알림에 문제가 없는 쪽입니다. */
export interface PermissionStatus {
  /** 앱 알림이 켜져 있는지 */
  notifications: boolean;
  /** "긴급" 알림 채널이 켜져 있는지 */
  emergencyChannel: boolean;
  /** 절전(배터리 최적화) 제외가 됐는지 */
  batteryExempt: boolean;
  /** "긴급" 채널이 방해 금지 중에도 울리는지 */
  dndAllowed: boolean;
  /** 이 APK가 FCM 토큰을 만들 수 있는지(`google-services.json`을 넣어 빌드했는지) */
  pushAvailable?: boolean;
}

export interface DevicePermissions {
  status(): Promise<PermissionStatus>;
  /** 알림 권한을 요청합니다. 이미 거부해 창이 뜨지 않으면 앱의 알림 설정 화면을 엽니다. */
  requestNotifications(): Promise<void>;
  requestBatteryExemption(): Promise<void>;
  requestDndAccess(): Promise<void>;
}

interface CarePermissionsPlugin {
  status(): Promise<PermissionStatus>;
  requestNotifications(): Promise<void>;
  requestBatteryExemption(): Promise<void>;
  requestDndAccess(): Promise<void>;
}

/**
 * 실제 플러그인을 늦게 불러옵니다. Capacitor 플러그인 Proxy를 그대로 Promise로 돌려주면 `await`가 `then`을 불러 실패하므로
 * 쓰는 메서드만 담은 보통 객체로 감쌉니다.
 */
export function createNativeDevicePermissions(): DevicePermissions {
  let loaded: Promise<{ plugin: CarePermissionsPlugin }> | null = null;
  const load = () =>
    (loaded ??= import("@capacitor/core").then(({ registerPlugin }) => ({ plugin: registerPlugin<CarePermissionsPlugin>("CarePermissions") })));
  return {
    status: async () => (await load()).plugin.status(),
    requestNotifications: async () => (await load()).plugin.requestNotifications(),
    requestBatteryExemption: async () => (await load()).plugin.requestBatteryExemption(),
    requestDndAccess: async () => (await load()).plugin.requestDndAccess(),
  };
}
