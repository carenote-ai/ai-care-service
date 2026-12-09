import { Card, ListState } from "@ai-care/ui";
import { MockFallPanel } from "./MockFallPanel.js";

/**
 * `AD-060` 사건 모니터 (명세 05장 9). 지금은 표 위쪽의 "모의 낙상" 구역(#415)만 있습니다.
 * 전체 사건 표(상태·종류·테스트·다음 동작 필터)와 줄을 누르면 여는 체인 타임라인(`?incidentId=`)은 #137이 이 파일에 더합니다.
 */
export function IncidentMonitor() {
  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">사건 모니터</h1>
      <MockFallPanel />
      <Card title="사건" titleAs="h2">
        <ListState state="empty" emptyMessage="사건 표와 체인 타임라인은 준비 중입니다." />
      </Card>
    </>
  );
}
