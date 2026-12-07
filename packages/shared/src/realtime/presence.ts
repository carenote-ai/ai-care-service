import type { RedisLike } from "./redis.js";

// 감지 기기의 WebSocket 연결 표시. 서버 여러 대 가운데 어디엔가 붙어 있는지 알아야 "끊겨 있으면 FCM `CHECK_STATE`"를 정할 수 있습니다.
// 연결한 서버가 서버 `PING`마다 보관 시간을 다시 잡으므로, 서버가 죽어도 몇 번의 ping 뒤에 저절로 "끊김"이 됩니다.

export const devicePresenceKey = (deviceId: string) => `ws:device:${deviceId}`;

export async function markDeviceConnected(redis: RedisLike, deviceId: string, connectionId: string, ttlSec: number): Promise<void> {
  await redis.set(devicePresenceKey(deviceId), connectionId, { exSec: ttlSec });
}

export async function isDeviceConnected(redis: RedisLike, deviceId: string): Promise<boolean> {
  return (await redis.get(devicePresenceKey(deviceId))) !== null;
}

/** 그 연결이 남긴 표시일 때만 지웁니다(같은 기기가 다른 연결로 이미 다시 붙었으면 그대로 둡니다). */
export async function clearDevicePresence(redis: RedisLike, deviceId: string, connectionId: string): Promise<void> {
  if ((await redis.get(devicePresenceKey(deviceId))) === connectionId) {
    await redis.del(devicePresenceKey(deviceId));
  }
}
