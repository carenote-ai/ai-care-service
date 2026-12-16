// 앱이 켜져 있을 때 받는 푸시와 "알림을 눌러 들어옴"을 `PushSource`로 잇습니다(이슈 #125 할 일 3·4번).
// - 앞에 있을 때 FCM 데이터가 오면 네이티브 서비스(`CareMessagingService`)가 플러그인에 넘기고(`pushNotificationReceived`), 여기서 `FcmNotificationData`로 확인해 긴급 창으로 보냅니다.
// - 알림을 누르면 네이티브가 알림 ID·사건 ID를 인텐트로 싣고 앱을 열고, 플러그인이 `pushNotificationActionPerformed`로 알려 줍니다.
// 데이터에 이름·주소·토큰은 없습니다. 형식이 맞지 않는 데이터는 버립니다.
import { FcmNotificationData, Uuid } from "@ai-care/contracts";
import type { NotificationTap, PushSource } from "./types.js";

/** `@capacitor/push-notifications`의 `PushNotifications` 가운데 쓰는 것만. 시험에서 가짜로 바꿉니다. */
export interface NativePushEvents {
  addListener(event: "pushNotificationReceived", listener: (notification: { data?: unknown }) => void): Promise<{ remove(): Promise<void> }>;
  addListener(
    event: "pushNotificationActionPerformed",
    listener: (action: { notification?: { data?: unknown } }) => void,
  ): Promise<{ remove(): Promise<void> }>;
}

/** 알림 데이터에서 갈 곳을 정하는 ID를 읽습니다. UUID가 아니면 null입니다. */
function readTap(data: unknown): NotificationTap | null {
  const value = data as { notificationId?: unknown; incidentId?: unknown; type?: unknown; visitLogId?: unknown } | null | undefined;
  const notificationId = Uuid.safeParse(value?.notificationId);
  if (!notificationId.success) return null;
  if (value?.type === "DOCUMENT_EXTRACTED") {
    const visitLogId = Uuid.safeParse(value.visitLogId);
    if (!visitLogId.success && value.visitLogId !== undefined) return null;
    return { notificationId: notificationId.data, type: "DOCUMENT_EXTRACTED", visitLogId: visitLogId.success ? visitLogId.data : null };
  }
  const incidentId = Uuid.safeParse(value?.incidentId);
  return incidentId.success ? { notificationId: notificationId.data, incidentId: incidentId.data } : null;
}

/** 비동기로 등록되는 듣기를, 등록이 끝나기 전에 풀어도 새지 않게 감쌉니다. */
function listen(register: () => Promise<{ remove(): Promise<void> }>): () => void {
  let removed = false;
  let handle: { remove(): Promise<void> } | null = null;
  void register()
    .then((h) => {
      if (removed) void h.remove().catch(() => {});
      else handle = h;
    })
    .catch(() => {});
  return () => {
    removed = true;
    void handle?.remove().catch(() => {});
    handle = null;
  };
}

export function createNativePushSource(loadPlugin: () => Promise<NativePushEvents>): PushSource {
  return {
    subscribe(listener) {
      return listen(async () => {
        const plugin = await loadPlugin();
        return plugin.addListener("pushNotificationReceived", (notification) => {
          const parsed = FcmNotificationData.safeParse(notification.data);
          if (parsed.success) listener(parsed.data);
        });
      });
    },
    onNotificationTap(listener: (tap: NotificationTap) => void) {
      return listen(async () => {
        const plugin = await loadPlugin();
        return plugin.addListener("pushNotificationActionPerformed", (action) => {
          const tap = readTap(action.notification?.data);
          if (tap) listener(tap);
        });
      });
    },
  };
}

/**
 * 실제 플러그인을 늦게 불러옵니다(PC 브라우저 묶음에 네이티브 코드가 먼저 실리지 않게).
 * 플러그인 Proxy를 그대로 Promise로 돌려주면 `await`가 `then`을 불러 실패하므로 보통 객체로 감쌉니다.
 */
export async function loadNativePushPlugin(): Promise<NativePushEvents> {
  const { PushNotifications } = await import("@capacitor/push-notifications");
  const plugin: NativePushEvents = PushNotifications;
  return { addListener: plugin.addListener.bind(plugin) };
}
