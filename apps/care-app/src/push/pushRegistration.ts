// 푸시(FCM) 토큰 등록 (명세 02 F-AUTH-06, 이슈 #97 중간발표 범위).
// 로그인한 뒤 알림 권한을 묻고, 받은 FCM 토큰을 서버(`POST /push-tokens`)에 등록합니다. 토큰이 바뀌면(`registration` 이벤트) 다시 등록합니다.
// 권한을 거부하면 등록하지 않습니다. 토큰 값은 로그·오류 메시지에 남기지 않습니다(실패는 조용히 넘기고 다음 로그인·앱 실행 때 다시 시도).
import type { PushTokenRegisterRequest } from "@ai-care/contracts";

/** `@capacitor/push-notifications`의 `PushNotifications` 가운데 쓰는 것만. 시험에서 가짜로 바꿉니다. */
export interface PushPlugin {
  checkPermissions(): Promise<{ receive: string }>;
  requestPermissions(): Promise<{ receive: string }>;
  register(): Promise<void>;
  addListener(event: "registration", listener: (token: { value: string }) => void): Promise<{ remove(): Promise<void> }>;
}

export type PushPlatform = PushTokenRegisterRequest["platform"];

export interface PushRegistrationOptions {
  plugin: PushPlugin;
  platform: PushPlatform;
  /** 서버에 등록합니다. 실패하면 던져도 됩니다(이 함수가 삼킵니다). */
  registerToken: (body: PushTokenRegisterRequest) => Promise<unknown>;
  /**
   * 폰의 지금 알림 설정. 보낼 때마다 다시 읽습니다. 같은 토큰의 등록은 서버의 값을 덮어쓰고, Android 12 이하에서는
   * 알림을 꺼도 플러그인 권한이 `granted`라서 이 값이 있어야 꺼짐이 남습니다. 읽을 수 없으면 켜진 것으로 봅니다.
   */
  readAlertSettings?: () => Promise<{ notifications: boolean; emergencyChannel: boolean } | null>;
}

/**
 * 권한을 확인·요청하고 토큰을 등록합니다. 돌려주는 함수는 듣기를 멈춥니다(로그아웃·화면 닫힘).
 * 권한이 `granted`가 아니면 등록하지 않고 멈추는 함수만 돌려줍니다.
 */
export async function startPushRegistration(options: PushRegistrationOptions): Promise<() => void> {
  const { plugin, platform, registerToken } = options;
  let stopped = false;
  let handle: { remove(): Promise<void> } | null = null;
  const stop = () => {
    stopped = true;
    void handle?.remove().catch(() => {});
    handle = null;
  };

  let permission = await plugin.checkPermissions();
  if (permission.receive.startsWith("prompt")) permission = await plugin.requestPermissions();
  if (permission.receive !== "granted" || stopped) return stop;

  const send = async (fcmToken: string) => {
    const settings = (await options.readAlertSettings?.().catch(() => null)) ?? null;
    if (stopped) return;
    await registerToken({
      fcmToken,
      platform,
      isNotificationEnabled: settings?.notifications ?? true,
      isEmergencyChannelEnabled: settings?.emergencyChannel ?? true,
    });
  };
  handle = await plugin.addListener("registration", (token) => {
    if (stopped) return;
    void send(token.value).catch(() => {});
  });
  if (stopped) {
    stop();
    return stop;
  }
  await plugin.register();
  return stop;
}
