import { Alert, Button } from "@ai-care/ui";
import { useEffect, useRef, useState } from "react";
import { nativePlatform } from "../../config/platform.js";
import { loadNativePlugin } from "../../push/PushRegistrar.js";
import { startPushRegistration, type PushPlatform, type PushPlugin } from "../../push/pushRegistration.js";
import { useServices } from "../../session/SessionProvider.js";

type Outcome = "registered" | "denied" | "browser" | "failed";

const MESSAGES: Record<Outcome, { tone: "success" | "warning" | "info"; text: string }> = {
  registered: { tone: "success", text: "승인되면 알림으로 알려 드립니다." },
  denied: { tone: "warning", text: "알림 권한이 꺼져 있습니다. 휴대폰 설정에서 이 앱의 알림을 켜 주세요." },
  browser: { tone: "info", text: "PC 브라우저에서는 알림을 받을 수 없습니다. 휴대폰 앱으로 로그인하면 승인 알림을 받을 수 있습니다." },
  failed: { tone: "warning", text: "알림을 설정하지 못했습니다. 잠시 뒤 다시 눌러 주세요." },
};

export interface ApprovalAlertButtonProps {
  /** 시험에서 가짜로 바꿉니다. */
  loadPlugin?: () => Promise<PushPlugin>;
  /** 시험에서 껍데기 여부를 정합니다. 기본은 Capacitor가 알려 주는 값입니다. */
  platform?: PushPlatform | null;
}

/**
 * `CM-030`의 "승인되면 알림 받기". 알림 권한을 요청하고 푸시 토큰을 등록합니다(#97의 `startPushRegistration`).
 * 승인 대기 계정도 `POST /push-tokens`를 부를 수 있습니다(F-AUTH-01 2번). 토큰 값은 화면·로그에 남기지 않습니다.
 */
export function ApprovalAlertButton({ loadPlugin = loadNativePlugin, platform }: ApprovalAlertButtonProps) {
  const { api, permissions } = useServices();
  const resolved = platform === undefined ? nativePlatform() : platform;
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopRef.current?.();
      stopRef.current = null;
    };
  }, []);

  async function enable() {
    if (busy) return;
    if (resolved === null) {
      setOutcome("browser");
      return;
    }
    setBusy(true);
    try {
      const plugin = await loadPlugin();
      stopRef.current?.();
      const stop = await startPushRegistration({
        plugin,
        platform: resolved,
        registerToken: (body) => api.registerPushToken(body),
        readAlertSettings: async () => (await permissions?.refresh()) ?? null,
      });
      if (!mounted.current) {
        stop();
        return;
      }
      stopRef.current = stop;
      const permission = await plugin.checkPermissions();
      setOutcome(permission.receive === "granted" ? "registered" : "denied");
    } catch {
      if (mounted.current) setOutcome("failed");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const message = outcome ? MESSAGES[outcome] : null;
  return (
    <div className="flex flex-col gap-2">
      <Button variant="secondary" block onClick={() => void enable()} disabled={busy}>
        {busy ? "알림 설정 중" : "승인되면 알림 받기"}
      </Button>
      {message ? <Alert tone={message.tone}>{message.text}</Alert> : null}
    </div>
  );
}
