// 앱이 켜져 있을 때 받는 푸시와 "알림을 눌러 들어옴"을 `PushSource`로 잇습니다(이슈 #125 할 일 3·4번).
// - 앞에 있을 때 FCM 데이터가 오면 네이티브 서비스(`CareMessagingService`)가 플러그인에 넘기고(`pushNotificationReceived`), 여기서 `FcmNotificationData`로 확인해 긴급 창으로 보냅니다.
// - 알림을 누르면 네이티브가 알림 ID·사건 ID를 인텐트로 싣고 앱을 열고, 플러그인이 `pushNotificationActionPerformed`로 알려 줍니다.
// 데이터에 이름·주소·토큰은 없습니다. 형식이 맞지 않는 데이터는 버립니다.
import { FcmNotificationData, NotificationType, Uuid } from "@ai-care/contracts";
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
  if (value?.type === "VISIT_FLAG") {
    // 규칙 알림은 늘 기록을 가리킵니다(#187). 기록 번호가 없거나 틀리면 버립니다.
    const visitLogId = Uuid.safeParse(value.visitLogId);
    return visitLogId.success ? { notificationId: notificationId.data, type: "VISIT_FLAG", visitLogId: visitLogId.data } : null;
  }
  const incidentId = Uuid.safeParse(value?.incidentId);
  // 사건이 없는 기기 끊김 알림은 사건 화면이 아니라 대상자 폰의 `RC-010`이 받습니다(#171).
  if (!incidentId.success && value?.type === "DEVICE_OFFLINE") return { notificationId: notificationId.data, type: "DEVICE_OFFLINE" };
  if (!incidentId.success) {
    // 사건이 없는 그 밖의 알림은 알림 종류를 알 때만 넘깁니다. 갈 화면은 `PushTapNavigator`가 알림함과 같은 규칙으로 정합니다(이슈 1072).
    const type = NotificationType.safeParse(value?.type);
    if (!type.success) return null;
    const idOf = (raw: unknown) => {
      const parsed = Uuid.safeParse(raw);
      return parsed.success ? parsed.data : null;
    };
    const extra = value as { reportId?: unknown; recipientId?: unknown };
    return { notificationId: notificationId.data, type: "GENERAL", notificationType: type.data, reportId: idOf(extra.reportId), visitLogId: idOf(value?.visitLogId), recipientId: idOf(extra.recipientId) };
  }
  // 형식이 맞지 않는 대상자 번호는 버리고 사건 화면으로는 보냅니다.
  const recipientId = Uuid.safeParse((value as { recipientId?: unknown }).recipientId);
  return incidentTap(notificationId.data, incidentId.data, recipientId.success ? recipientId.data : null, value?.type, isBundle((value as { bundle?: unknown }).bundle));
}

/** 사건 알림 누름 값. 대상자 번호와 알림 종류는 형식이 맞을 때만 싣습니다(알림 종류가 틀려도 사건 화면으로는 보냅니다). */
function incidentTap(notificationId: string, incidentId: string, recipientId: string | null, type: unknown, bundle = false): NotificationTap {
  const notificationType = NotificationType.safeParse(type);
  return {
    notificationId,
    incidentId,
    ...(recipientId ? { recipientId } : {}),
    ...(notificationType.success ? { notificationType: notificationType.data } : {}),
    ...(bundle ? { bundle: true as const } : {}),
  };
}

/** 묶음 알림 표시(#181). 네이티브가 문자열 "true"로 싣습니다. */
function isBundle(value: unknown): boolean {
  return value === true || value === "true";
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

/**
 * 내장 화면(APK 안의 앱)을 켤 때 네이티브가 주소 쿼리에 실어 보낸 알림 누름을 읽습니다(`EmbeddedLaunchPolicy`).
 * 화면이 바뀌는 사이 플러그인의 누름 이벤트를 놓쳐도 같은 사건을 열기 위한 것입니다. UUID가 아니면 `null`입니다.
 * 알림 종류(`tapType`)는 도착 확인처럼 내장 화면에서 답하는 알림을 알아보는 데 씁니다(#136).
 */
export function readLaunchTap(search: string): NotificationTap | null {
  const params = new URLSearchParams(search);
  const notificationId = Uuid.safeParse(params.get("tapNotificationId"));
  const incidentId = Uuid.safeParse(params.get("tapIncidentId"));
  if (!notificationId.success || !incidentId.success) return null;
  const recipientId = Uuid.safeParse(params.get("tapRecipientId"));
  return incidentTap(notificationId.data, incidentId.data, recipientId.success ? recipientId.data : null, params.get("tapType"), params.get("tapBundle") === "1");
}

export function createNativePushSource(loadPlugin: () => Promise<NativePushEvents>, initialTap: NotificationTap | null = null): PushSource {
  // 앱이 꺼진 동안 쌓인 누름은 플러그인이 처음 걸린 듣기에 한 번만 줍니다. 화면이 듣기를 풀었다 다시 걸면 그 누름을 잃으므로
  // 플러그인 듣기는 한 번만 걸어 두고, 받을 곳이 없는 동안의 누름은 마지막 하나를 들고 있습니다(#124).
  let tapListener: ((tap: NotificationTap) => void) | null = null;
  let heldTap: NotificationTap | null = initialTap;
  let tapRegistered = false;
  // 첫 인텐트는 플러그인에도 같은 누름으로 한 번 더 옵니다. 쿼리로 받은 것과 같은 알림이면 한 번 버립니다(이동·열람 보고가 두 번 가지 않게).
  let duplicateOf: string | null = initialTap?.notificationId ?? null;
  const registerTap = () => {
    if (tapRegistered) return;
    tapRegistered = true;
    void loadPlugin()
      .then((plugin) =>
        plugin.addListener("pushNotificationActionPerformed", (action) => {
          const tap = readTap(action.notification?.data);
          if (!tap) return;
          if (duplicateOf !== null && tap.notificationId === duplicateOf) {
            duplicateOf = null;
            return;
          }
          if (tapListener) tapListener(tap);
          else heldTap = tap;
        }),
      )
      .catch(() => {
        tapRegistered = false;
      });
  };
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
      tapListener = listener;
      registerTap();
      if (heldTap) {
        const tap = heldTap;
        heldTap = null;
        listener(tap);
      }
      return () => {
        if (tapListener === listener) tapListener = null;
      };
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
