import type { ClientVersionUnsupportedDetails } from "@ai-care/contracts";

/** 서버가 거절한 앱 버전 정보. 버전은 `주.부.수` 형식입니다(명세 05장 `CM-091`). */
export interface VersionBlock {
  currentVersion: string;
  requiredVersion: string;
  /** 보안 차단 버전보다 낮아 사건 중에도 막힌 경우. */
  securityBlocked: boolean;
}

/**
 * 서버가 이 앱 버전을 받아 주지 않는다는 사실을 들고 있습니다(403 `CLIENT_VERSION_UNSUPPORTED`, 이슈 #123·#124).
 * 한 번 막히면 앱을 업데이트해 새로 켜기 전에는 풀리지 않습니다(명세: 업데이트하기 전에는 다른 화면으로 갈 수 없음).
 * 사건이 진행 중이면 서버가 이 응답을 내지 않으므로(보안 차단 버전 제외) "사건 중에는 미룬다"는 서버가 정합니다.
 */
export interface VersionGate {
  get(): VersionBlock | null;
  report(details: ClientVersionUnsupportedDetails): void;
  subscribe(listener: () => void): () => void;
}

export function createVersionGate(): VersionGate {
  let block: VersionBlock | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => block,
    report(details) {
      const next: VersionBlock = {
        currentVersion: details.currentVersion,
        requiredVersion: details.requiredVersion,
        securityBlocked: details.reason === "SECURITY_BLOCKED",
      };
      // 이미 보안 차단이면 낮은 단계 응답으로 되돌리지 않습니다. 같은 내용이면 다시 알리지 않습니다.
      if (block?.securityBlocked && !next.securityBlocked) return;
      if (block && block.currentVersion === next.currentVersion && block.requiredVersion === next.requiredVersion && block.securityBlocked === next.securityBlocked) return;
      block = next;
      listeners.forEach((l) => l());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
