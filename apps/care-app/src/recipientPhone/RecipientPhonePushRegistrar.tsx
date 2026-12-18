import { useEffect } from "react";
import { registerPushToken } from "../api/pushTokens.js";
import { nativePlatform } from "../config/platform.js";
import { loadNativePlugin } from "../push/PushRegistrar.js";
import { startPushRegistration, type PushPlatform, type PushPlugin } from "../push/pushRegistration.js";
import { usePhoneStatus, useRecipientPhoneSession } from "./RecipientPhoneProvider.js";

export interface RecipientPhonePushRegistrarProps {
  /** 시험에서 가짜로 바꿉니다. */
  loadPlugin?: () => Promise<PushPlugin>;
  /** 시험에서 껍데기 여부를 정합니다. 기본은 Capacitor가 알려 주는 값입니다. */
  platform?: PushPlatform | null;
}

/**
 * 등록한 대상자 폰이 알림 권한을 묻고 푸시(FCM) 토큰을 등록하게 합니다(F-AUTH-11 5번, #97과 같은 방식). 화면은 없습니다.
 * 대상자 폰 토큰으로 `POST /push-tokens`를 부르고, 서버가 주인을 `recipient_devices` 행으로 적습니다. PC 브라우저에서는 아무것도 하지 않습니다.
 * 알림 권한 상태 보고(`PATCH /push-tokens`)와 설정 읽기(`CarePermissions`)는 #171로 넘깁니다. "긴급" 채널은 Android 네이티브(`NotificationChannels.ensureAll`)가 이미 만듭니다.
 */
export function RecipientPhonePushRegistrar({ loadPlugin = loadNativePlugin, platform }: RecipientPhonePushRegistrarProps) {
  const phone = useRecipientPhoneSession();
  const status = usePhoneStatus();
  const resolved = platform === undefined ? nativePlatform() : platform;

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
          registerToken: (body) => registerPushToken(phone.http, body),
          // 대상자 폰은 알림 설정 화면(`CM-040`)이 없습니다. 설정을 읽지 못하므로 켜진 것으로 등록합니다(#171에서 실제 값으로 바꿉니다).
          readAlertSettings: async () => null,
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
  }, [status, resolved, phone, loadPlugin]);

  return null;
}
