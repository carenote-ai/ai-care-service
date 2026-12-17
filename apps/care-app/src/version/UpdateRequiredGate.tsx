import { useSyncExternalStore, type ReactNode } from "react";
import { UpdateRequired } from "../pages/CM-091_UpdateRequired/index.js";
import type { VersionGate } from "./versionGate.js";

/** 서버가 앱 버전을 거절했으면 앱 전체 대신 `CM-091`을 보입니다. 아니면 그대로 자식을 보입니다. */
export function UpdateRequiredGate({ gate, children }: { gate: VersionGate | null; children: ReactNode }) {
  const block = useSyncExternalStore(
    (listener) => (gate ? gate.subscribe(listener) : () => undefined),
    () => (gate ? gate.get() : null),
  );
  return block ? <UpdateRequired block={block} /> : <>{children}</>;
}
