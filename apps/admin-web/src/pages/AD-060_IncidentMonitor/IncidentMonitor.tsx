import { useState } from "react";
import { IncidentBoard } from "./IncidentBoard.js";
import { MockFallPanel } from "./MockFallPanel.js";

/**
 * `AD-060` 사건 모니터 (명세 05장 9, 02 F-ADM-02, 이슈 #137). 전체 사건 표와 체인 타임라인은 `IncidentBoard`에 있습니다.
 * 표 위쪽에는 "모의 낙상" 구역(F-ADM-05, #415)이 있습니다. 모의 낙상을 보내면 표가 새로 고침 없이 새 사건을 맨 위에 보입니다(#1039).
 */
export function IncidentMonitor() {
  const [sentCount, setSentCount] = useState(0);
  return (
    <div className="cn-admin-page">
      <div className="cn-admin-head">
        <h1>사건 모니터</h1>
      </div>
      <MockFallPanel onSent={() => setSentCount((n) => n + 1)} />
      <IncidentBoard refreshSignal={sentCount} />
    </div>
  );
}
