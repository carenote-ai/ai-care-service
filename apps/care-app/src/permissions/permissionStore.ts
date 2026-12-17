import type { DevicePermissions, PermissionStatus } from "./devicePermissions.js";

/** 폰 설정의 지금 값을 화면들이 함께 보게 담아 둡니다. 읽지 못하면 앞의 값(처음에는 `null`)을 그대로 둡니다. */
export interface PermissionStore {
  device: DevicePermissions;
  snapshot(): PermissionStatus | null;
  subscribe(listener: () => void): () => void;
  /** 다시 읽습니다. 앱을 열 때와 앞으로 돌아올 때 부릅니다. */
  refresh(): Promise<PermissionStatus | null>;
}

function same(a: PermissionStatus | null, b: PermissionStatus): boolean {
  return (
    a !== null &&
    a.notifications === b.notifications &&
    a.emergencyChannel === b.emergencyChannel &&
    a.batteryExempt === b.batteryExempt &&
    a.dndAllowed === b.dndAllowed
  );
}

export function createPermissionStore(device: DevicePermissions): PermissionStore {
  let value: PermissionStatus | null = null;
  const listeners = new Set<() => void>();
  return {
    device,
    snapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async refresh() {
      try {
        const next = await device.status();
        if (!same(value, next)) {
          value = next;
          listeners.forEach((listener) => listener());
        }
      } catch {
        // 플러그인을 못 부르면 앱 사용을 막지 않습니다.
      }
      return value;
    },
  };
}
