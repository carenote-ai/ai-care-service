import { useEffect } from "react";
import { nativePlatform } from "../config/platform.js";
import { useServices, useSession } from "../session/SessionProvider.js";
import { startPushRegistration, type PushPlugin, type PushPlatform } from "./pushRegistration.js";

/** 푸시를 받는 역할. 서버가 이 역할에만 `POST /push-tokens`를 엽니다(관리자·대상자 폰 제외). */
const RECEIVING_ROLES = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const;

/**
 * 실제 플러그인을 늦게 불러옵니다.
 * Capacitor 플러그인은 모든 속성을 네이티브 메서드로 보는 Proxy라서 그대로 Promise로 돌려주면
 * `await`가 `then`을 불러 "PushNotifications.then() is not implemented"로 실패합니다. 쓰는 메서드만 담은 보통 객체로 감쌉니다.
 */
export async function loadNativePlugin(): Promise<PushPlugin> {
  const { PushNotifications: plugin } = await import("@capacitor/push-notifications");
  return {
    checkPermissions: () => plugin.checkPermissions(),
    requestPermissions: () => plugin.requestPermissions(),
    register: () => plugin.register(),
    addListener: (event, listener) => plugin.addListener(event, listener),
  };
}

export interface PushRegistrarProps {
  /** 시험에서 가짜로 바꿉니다. */
  loadPlugin?: () => Promise<PushPlugin>;
  /** 시험에서 껍데기 여부를 정합니다. 기본은 Capacitor가 알려 주는 값입니다. */
  platform?: PushPlatform | null;
}

/**
 * 로그인한 담당자·보호자 폰이 알림 권한을 묻고 FCM 토큰을 등록하게 합니다(#97). 화면은 없습니다.
 * PC 브라우저에서는 아무것도 하지 않습니다. 승인 대기 계정도 등록합니다(승인 푸시용).
 */
export function PushRegistrar({ loadPlugin = loadNativePlugin, platform }: PushRegistrarProps) {
  const { api } = useServices();
  const { status, me } = useSession();
  const resolved = platform === undefined ? nativePlatform() : platform;
  const role = me?.role ?? null;
  const eligible = status === "authenticated" && role !== null && (RECEIVING_ROLES as readonly string[]).includes(role);

  useEffect(() => {
    if (!eligible || resolved === null) return;
    let stop: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      try {
        const plugin = await loadPlugin();
        const stopper = await startPushRegistration({ plugin, platform: resolved, registerToken: (body) => api.registerPushToken(body) });
        if (cancelled) stopper();
        else stop = stopper;
      } catch {
        // 플러그인을 못 불러오거나 권한 확인이 실패해도 앱 사용을 막지 않습니다. 다음 로그인·실행 때 다시 시도합니다.
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [eligible, resolved, api, loadPlugin]);

  return null;
}
