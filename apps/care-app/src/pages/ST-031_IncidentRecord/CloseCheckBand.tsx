import { Alert, Button, formatKstTime } from "@ai-care/ui";

export interface CloseCheckBandProps {
  /** 답할 수 있는 마지막 시각(서버가 준 `myPermissions.call119Until`, 오탐 조치 + `incident.reopen_window_min`). 없으면 이미 지난 것으로 봅니다. */
  until: string | null;
  nowMs: number;
  busy: boolean;
  onCall119: () => void;
  onConfirmFalse: () => void;
}

/**
 * `ST-031`의 닫은 뒤 확인 띠(명세 05장 ST-031 "닫은 뒤 확인", 03 F-INC-10, 이슈 #136).
 * 닫은 뒤 확인 알림(`INCIDENT_CLOSE_CHECK`)을 눌러 들어온 담당자에게 위쪽에 띠와 "119 신고", "오탐 맞음"을 보여 줍니다.
 * 답할 시간이 지나면 버튼을 막고 안내합니다. 시간은 서버가 정한 값만 씁니다.
 */
export function CloseCheckBand({ until, nowMs, busy, onCall119, onConfirmFalse }: CloseCheckBandProps) {
  const untilMs = until ? Date.parse(until) : Number.NaN;
  const isOpen = Number.isFinite(untilMs) && untilMs > nowMs;
  return (
    <Alert tone="danger" title="오탐으로 닫힌 뒤에도 일어나지 않았습니다">
      <div className="flex flex-col gap-2">
        {isOpen ? <p>{formatKstTime(until!)}까지 답할 수 있습니다.</p> : <p>답할 수 있는 시간이 지났습니다.</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" size="medium" disabled={!isOpen || busy} onClick={onCall119}>
            119 신고
          </Button>
          <Button variant="secondary" size="medium" disabled={!isOpen || busy} onClick={onConfirmFalse}>
            오탐 맞음
          </Button>
        </div>
      </div>
    </Alert>
  );
}
