import { IncidentBoard } from "./IncidentBoard.js";

/**
 * `AD-060` 사건 모니터 (명세 05장 9, 02 F-ADM-02, 이슈 #137). 전체 사건 표와 체인 타임라인은 `IncidentBoard`에 있습니다.
 * 표 위쪽의 "모의 낙상" 구역(F-ADM-05)은 #415(PR #457)가 이 파일에 `<MockFallPanel />` 한 줄로 더합니다.
 */
export function IncidentMonitor() {
  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">사건 모니터</h1>
      <IncidentBoard />
    </>
  );
}
