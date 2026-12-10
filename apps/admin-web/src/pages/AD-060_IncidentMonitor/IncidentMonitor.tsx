import { IncidentBoard } from "./IncidentBoard.js";
import { MockFallPanel } from "./MockFallPanel.js";

/**
 * `AD-060` 사건 모니터 (명세 05장 9, 02 F-ADM-02, 이슈 #137). 전체 사건 표와 체인 타임라인은 `IncidentBoard`에 있습니다.
 * 표 위쪽에는 "모의 낙상" 구역(F-ADM-05, #415)이 있습니다.
 */
export function IncidentMonitor() {
  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">사건 모니터</h1>
      <MockFallPanel />
      <IncidentBoard />
    </>
  );
}
