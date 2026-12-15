import { Alert, AppFrame, Badge, Button, Card, ChoiceChips, InfoRows, MediaSlot, formatKstTime } from "@ai-care/ui";
import type { FalseAlarmReason, IncidentOutcome } from "@ai-care/contracts";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { IncidentDetail, OutcomeRequest } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import {
  CLOSE_METHOD_LABEL,
  FALSE_ALARM_REASON_OPTIONS,
  OUTCOME_OPTIONS,
  TYPE_LABEL,
  actedText,
  call119UntilText,
  cameraLines,
  genderLabel,
  isOutcomeLocked,
  recordActionPanel,
  resultLabel,
  type ActionButtonKey,
} from "../../features/incident/view.js";
import { ActionButtons } from "../ST-020_IncidentResponse/ActionButtons.js";

/**
 * ST-031 사건 기록이 쓰는 필드. 주소와 전화번호는 이 목록에 없습니다: 화면이 가리는 것이 아니라 읽지 않는 값입니다.
 * 서버도 이 화면의 응답에는 상세 주소와 전화번호를 넣지 않습니다(명세 05장 ST-031).
 */
export function toRecordView(detail: IncidentDetail) {
  return {
    id: detail.id,
    type: detail.type,
    isTest: detail.isTest,
    detectedAt: detail.detectedAt,
    recipient: { name: detail.recipient.name, age: detail.recipient.age, gender: detail.recipient.gender },
    cameras: detail.cameras,
    action: detail.action,
    close: detail.close,
    report: detail.report ?? null,
  };
}

export interface IncidentRecordProps {
  detail: IncidentDetail;
  onBack: () => void;
  isStale: boolean;
  /** 지금 시각(ms). 오탐 뒤 "119 신고"를 누를 수 있는 시간이 지났는지 보는 데만 씁니다. */
  nowMs?: number;
  /** "119 신고"를 눌렀을 때. 확인 창(`ST-021`)을 열고 거기서 확인해야 저장됩니다(#132). */
  onSelectAction?: (key: ActionButtonKey) => void;
  /** 저장에 실패해 창을 닫은 뒤의 "저장하지 못했습니다" 띠와 재시도 */
  saveFailure?: { text: string; onRetry: () => void } | null;
  /** 서버가 정한 상태로 화면을 바꾼 까닭 등 */
  actionNotice?: { tone: "warning" | "danger"; text: string } | null;
  /** 결과 분류를 고르는 즉시 저장합니다(F-INC-04). 없으면 결과 분류는 읽기만 합니다. */
  onSaveOutcome?: (body: OutcomeRequest) => void;
  /** 결과 분류 저장에 실패해 "저장하지 못했습니다"를 보이는지 */
  outcomeFailed?: boolean;
}

/**
 * ST-031 사건 기록 (명세 05장). 끝난 사건을 다시 보는 화면이라 상세 주소가 없습니다.
 * 조치 버튼도 없지만, 다른 담당자가 오탐으로 끝낸 사건은 서버가 정한 시간(`call119Until`) 동안 "119 신고" 하나를 둡니다(`recordActionPanel`).
 */
export function IncidentRecord({ detail, onBack, isStale, nowMs, onSelectAction, saveFailure, actionNotice, onSaveOutcome, outcomeFailed }: IncidentRecordProps) {
  const view = toRecordView(detail);
  const time = (iso: string) => formatKstTime(iso);
  const acted = actedText(detail, time);
  const cameras = cameraLines(detail);
  const panel = recordActionPanel(detail, nowMs);
  const call119Line = panel.buttons.some((b) => !b.disabled) ? call119UntilText(detail, time) : null;
  const locked = isOutcomeLocked(detail);
  // 고른 값은 저장 응답을 기다리지 않고 바로 보입니다. 서버가 준 값은 상세를 다시 받으면 들어옵니다.
  const [picked, setPicked] = useState<{ outcome?: IncidentOutcome; reason?: FalseAlarmReason }>({});
  const outcome: IncidentOutcome | null = locked ? "FALSE_ALARM" : (picked.outcome ?? detail.outcome ?? null);
  const reason = picked.reason ?? null;
  const save = (next: { outcome: IncidentOutcome; reason?: FalseAlarmReason }) => {
    setPicked(next.outcome === "FALSE_ALARM" ? { outcome: next.outcome, ...(next.reason ? { reason: next.reason } : {}) } : { outcome: next.outcome });
    onSaveOutcome?.({ outcome: next.outcome, ...(next.outcome === "FALSE_ALARM" && next.reason ? { falseAlarmReason: next.reason } : {}) });
  };
  return (
    <AppFrame title="사건 기록" onBack={onBack}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="gray" size="large">
          {TYPE_LABEL[view.type]}
        </Badge>
        <Badge tone="information" size="large">
          {resultLabel(view)}
        </Badge>
        {view.isTest ? (
          <Badge tone="gray" size="large">
            테스트
          </Badge>
        ) : null}
      </div>

      {isStale ? <Alert tone="warning">최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 보여 줍니다.</Alert> : null}
      {saveFailure ? (
        <Alert tone="danger">
          <div className="flex flex-wrap items-center gap-2">
            <span>{saveFailure.text}</span>
            <Button variant="danger" size="medium" onClick={saveFailure.onRetry}>
              재시도
            </Button>
          </div>
        </Alert>
      ) : null}
      {actionNotice ? <Alert tone={actionNotice.tone}>{actionNotice.text}</Alert> : null}

      <Card title="대상자" titleAs="h2">
        <InfoRows
          label="대상자 요약"
          rows={[
            { label: "성명", value: <strong className="text-fg-strong">{view.recipient.name}</strong> },
            { label: "나이·성별", value: `${view.recipient.age}세 ${genderLabel(view.recipient.gender)}`.trim() },
            { label: "카메라", value: cameras.map((c) => c.label).join(", ") || "-" },
            { label: "감지", value: time(view.detectedAt) },
          ]}
        />
      </Card>

      <Card title="조치 내용" titleAs="h2">
        <p>{acted ?? "조치 기록이 없습니다"}</p>
        {view.close?.closeMethod ? <p className="text-fg-subtle">종료 수단: {CLOSE_METHOD_LABEL[view.close.closeMethod]}</p> : null}
        {panel.blockedText ? <p className="text-fg-subtle">{panel.blockedText}</p> : null}
        {view.close?.linkedIncidentId ? (
          <Link className="text-fg-primary underline" to={ROUTES.incident(view.close.linkedIncidentId)}>
            이어진 새 사건 보기
          </Link>
        ) : null}
      </Card>

      <MediaSlot label="낙상 직전 10초">
        <strong className="text-heading text-fg-strong">낙상 직전 10초</strong>
        <span>스켈레톤 재생은 준비 중입니다</span>
      </MediaSlot>

      <Card title="결과 분류" titleAs="h2">
        <ChoiceChips
          label="결과"
          options={OUTCOME_OPTIONS}
          value={outcome}
          disabled={locked || !onSaveOutcome}
          onChange={(value) => save({ outcome: value, ...(value === "FALSE_ALARM" && reason ? { reason } : {}) })}
        />
        {locked ? <p className="text-fg-subtle">오탐으로 끝낸 사건이라 결과가 오탐으로 기록되었습니다. 사유만 고칠 수 있습니다.</p> : null}
        {outcome === "FALSE_ALARM" ? (
          <ChoiceChips
            label="오탐 사유"
            options={FALSE_ALARM_REASON_OPTIONS}
            value={reason}
            disabled={!onSaveOutcome}
            onChange={(value) => save({ outcome: "FALSE_ALARM", reason: value })}
          />
        ) : null}
        {outcome === null ? <p className="text-fg-subtle">아직 결과를 고르지 않았습니다. 사건 보고서를 승인하려면 필요합니다.</p> : null}
        {outcomeFailed ? <Alert tone="danger">결과를 저장하지 못했습니다. 다시 골라 주세요.</Alert> : null}
      </Card>

      {call119Line ? <p className="text-fg-subtle">{call119Line}</p> : null}
      <ActionButtons buttons={panel.buttons} onSelect={onSelectAction} />

      {/* 사건 보고서 보기(요소 7)는 자리만 둡니다. `view.report`가 있을 때 `ST-060`·`SW-031`로 가는 버튼은 두 화면을 만드는 #160이 켭니다. */}
    </AppFrame>
  );
}
