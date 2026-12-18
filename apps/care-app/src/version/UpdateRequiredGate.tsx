import { useSyncExternalStore, type ReactNode } from "react";
import { LoginEmergencyBandView } from "../features/emergencyBand/LoginEmergencyBand.js";
import { useEmergencyBand } from "../features/emergencyBand/useEmergencyBand.js";
import { UpdateRequired } from "../pages/CM-091_UpdateRequired/index.js";
import type { CareApi } from "../api/index.js";
import type { EmergencyBandTarget } from "../push/emergencyBand.js";
import type { VersionGate } from "./versionGate.js";

/**
 * 서버가 앱 버전을 거절했으면 앱 전체 대신 `CM-091`을 보입니다. 아니면 그대로 자식을 보입니다.
 * 보안 차단 버전이고 긴급 알림을 눌러 들어왔으면 사건 중에도 `CM-010`의 긴급 띠와 "업데이트" 버튼만 보입니다(05장 `CM-091`, #127).
 */
const NO_API: Pick<CareApi, "getEmergencyBand"> = { getEmergencyBand: () => Promise.reject(new Error("띠를 부를 API가 없습니다.")) };

export function UpdateRequiredGate({
  gate,
  emergencyBand = null,
  api,
  children,
}: {
  gate: VersionGate | null;
  /** 긴급 알림을 눌러 내장 화면으로 열렸을 때 띠를 보일 사건. 없으면 띠 없이 `CM-091`만 */
  emergencyBand?: EmergencyBandTarget | null;
  api?: Pick<CareApi, "getEmergencyBand">;
  children: ReactNode;
}) {
  const block = useSyncExternalStore(
    (listener) => (gate ? gate.subscribe(listener) : () => undefined),
    () => (gate ? gate.get() : null),
  );
  const { band, nowMs } = useEmergencyBand(block?.securityBlocked && api ? emergencyBand : null, api ?? NO_API);
  if (!block) return <>{children}</>;
  return <UpdateRequired block={block} band={band ? <LoginEmergencyBandView band={band} nowMs={nowMs} /> : undefined} />;
}
