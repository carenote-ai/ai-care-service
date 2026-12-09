import type { ActivityProfileName } from "./activity.js";
import { SIMULATOR_DEVICE_ID, SIMULATOR_TOKEN_ID } from "./defaults.js";

// `simulate heartbeat --all-seed-devices`가 heartbeat를 보내는 시드 기기 3대 (이슈 #297).
// 값은 시드(`backend/api/src/seed/ids.ts`의 `SEED_IDS.devices`, `SEED_DEVICE_TOKEN_IDS`)와 같아야 합니다.
// 같은 값을 `backend/api/src/seed/simulator-compat.test.ts`가 시드 쪽에서 다시 확인합니다.

export interface SeedDevice {
  /** 로그 줄 앞에 붙이는 이름 */
  label: string;
  deviceId: string;
  /** 로컬 서명 토큰의 `jti`(`devices.token_id`) */
  tokenId: string;
}

export const SEED_DEVICES: readonly SeedDevice[] = [
  { label: "안방", deviceId: "50000000-0000-4000-8000-000000000001", tokenId: "seed-device-token-bedroom" },
  { label: "거실", deviceId: "50000000-0000-4000-8000-000000000002", tokenId: "seed-device-token-living-room" },
  { label: "시뮬레이터", deviceId: SIMULATOR_DEVICE_ID, tokenId: SIMULATOR_TOKEN_ID },
];

/** `simulate activity`가 기본으로 활동 요약을 보내는 시드 기기 2대와 그 1시간 모양(#380). 시뮬레이터 기기는 위치 라벨이 방 이름이 아니라 뺍니다. */
export const ACTIVITY_SEED_DEVICES: ReadonlyArray<SeedDevice & { profile: ActivityProfileName }> = [
  { ...(SEED_DEVICES[0] as SeedDevice), profile: "bedroom" },
  { ...(SEED_DEVICES[1] as SeedDevice), profile: "livingRoom" },
];

/**
 * `--all-seed-devices`는 기기마다 로컬에서 서명한 토큰을 쓰므로, 기기 하나를 정하는 옵션과 같이 줄 수 없습니다.
 * 같이 준 옵션 이름을 돌려줍니다(없으면 빈 배열).
 */
export function conflictingOptions(values: { token?: string | undefined; "device-id"?: string | undefined; "token-id"?: string | undefined }): string[] {
  const names: string[] = [];
  if (values.token !== undefined) names.push("--token");
  if (values["device-id"] !== undefined) names.push("--device-id");
  if (values["token-id"] !== undefined) names.push("--token-id");
  return names;
}
