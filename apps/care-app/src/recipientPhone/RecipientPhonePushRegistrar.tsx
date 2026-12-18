import { useEffect, useMemo, useRef } from "react";
import { ApiError } from "../api/client.js";
import { registerPushToken, updatePushToken } from "../api/pushTokens.js";
import { isNativeShell, nativePlatform } from "../config/platform.js";
import { createNativeDevicePermissions, type DevicePermissions } from "../permissions/devicePermissions.js";
import { createPermissionStore } from "../permissions/permissionStore.js";
import { loadNativePlugin } from "../push/PushRegistrar.js";
import { startPushRegistration, type PushPlatform, type PushPlugin } from "../push/pushRegistration.js";
import { usePhoneStatus, useRecipientPhoneSession } from "./RecipientPhoneProvider.js";

export interface RecipientPhonePushRegistrarProps {
  /** 시험에서 가짜로 바꿉니다. */
  loadPlugin?: () => Promise<PushPlugin>;
  /** 시험에서 껍데기 여부를 정합니다. 기본은 Capacitor가 알려 주는 값입니다. */
  platform?: PushPlatform | null;
  /** 폰의 알림·채널 설정을 읽는 곳(`CarePermissions`). 시험에서 가짜로 바꿉니다. 기본은 앱 셸(Android)에서만 실제 플러그인이고 PC 브라우저는 없음입니다. */
  devicePermissions?: DevicePermissions | null;
}

/**
 * 등록한 대상자 폰이 알림 권한을 묻고 푸시(FCM) 토큰을 등록하게 합니다(F-AUTH-11 5번, #97과 같은 방식). 화면은 없습니다.
 * 대상자 폰 토큰으로 `POST /push-tokens`를 부르고, 서버가 주인을 `recipient_devices` 행으로 적습니다. PC 브라우저에서는 아무것도 하지 않습니다.
 * 폰의 알림·"긴급" 채널 설정은 `CarePermissions`로 읽어 등록 때 싣고(#97 `PushRegistrar`와 같은 방식), 앱을 열 때와 앞으로 돌아와 설정이 바뀌었을 때
 * `PATCH /push-tokens/{id}`로 서버에 알립니다(#171). "긴급" 채널은 Android 네이티브(`NotificationChannels.ensureAll`)가 만듭니다.
 * 대상자 폰은 담당자 로그인 세션이 없어 `SessionProvider` 밖에서도 돌도록 설정 저장소를 이 컴포넌트가 직접 둡니다.
 */
export function RecipientPhonePushRegistrar({ loadPlugin = loadNativePlugin, platform, devicePermissions }: RecipientPhonePushRegistrarProps) {
  const phone = useRecipientPhoneSession();
  const status = usePhoneStatus();
  const resolved = platform === undefined ? nativePlatform() : platform;
  const device = devicePermissions === undefined ? (isNativeShell() ? createNativeDevicePermissions() : null) : devicePermissions;
  const store = useMemo(() => (device ? createPermissionStore(device) : null), [device]);
  /** 서버가 준 이 폰의 푸시 토큰 ID. 설정 보고(`PATCH`)에 씁니다. */
  const pushTokenId = useRef<string | null>(null);

  useEffect(() => {
    if (status !== "registered" || resolved === null) return;
    let stop: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      try {
        const plugin = await loadPlugin();
        const stopper = await startPushRegistration({
          plugin,
          platform: resolved,
          registerToken: async (body) => {
            const result = await registerPushToken(phone.http, body);
            pushTokenId.current = result.pushTokenId;
            return result;
          },
          // 읽지 못하면(PC 브라우저 등) 켜진 것으로 등록합니다.
          readAlertSettings: async () => (await store?.refresh()) ?? null,
        });
        if (cancelled) stopper();
        else stop = stopper;
      } catch {
        // 플러그인을 못 불러오거나 권한 확인이 실패해도 앱 사용을 막지 않습니다. 다음 실행 때 다시 시도합니다.
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [status, resolved, phone, loadPlugin, store]);

  // 앱을 열 때와 앞으로 돌아왔을 때 알림 권한·"긴급" 채널 상태를 서버에 알립니다. 등록한 토큰이 없으면 아무것도 하지 않습니다.
  useEffect(() => {
    if (status !== "registered" || !store) return;
    const report = async () => {
      const current = await store.refresh();
      const id = pushTokenId.current;
      if (!current || id === null) return;
      try {
        await updatePushToken(phone.http, id, { isNotificationEnabled: current.notifications, isEmergencyChannelEnabled: current.emergencyChannel });
      } catch (error) {
        // 지워진 토큰이면 다음 등록에서 새 ID를 받습니다.
        if (error instanceof ApiError && error.status === 404) pushTokenId.current = null;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void report();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [status, store, phone]);

  return null;
}
