import { Alert, AppFrame, Badge, Button, Card, InfoRows, formatKstTime } from "@ai-care/ui";
import type { Role } from "@ai-care/contracts";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { IncidentDetail } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";
import {
  CLOSE_METHOD_LABEL,
  TYPE_LABEL,
  actedText,
  call119UntilText,
  cameraLines,
  canReopen,
  genderLabel,
  recordActionPanel,
  resultLabel,
  type ActionButtonKey,
} from "../../features/incident/view.js";
import { OutcomeCard } from "../../features/incident/OutcomeCard.js";
import { ReopenedFromNotice } from "../../features/incident/ReopenedFromNotice.js";
import { OUTCOME_ANCHOR_ID } from "../../features/incident/useCheckReply.js";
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

/**
 * 요소 7 "사건 보고서 보기"가 여는 곳(명세 부록 B 231번). 사회복지사의 검토 대기 보고서는 `SW-031`, 그 밖은 `ST-060` 1번 절입니다.
 * 보고서가 없으면 `null`이라 버튼을 두지 않습니다.
 */
export function reportLinkFor(report: ReturnType<typeof toRecordView>["report"], role: Role | undefined): string | null {
  if (!report) return null;
  return role === "SOCIAL_WORKER" && report.status === "PENDING_REVIEW" ? ROUTES.socialWorkerReport(report.id) : ROUTES.report(report.id, 1);
}

export interface IncidentRecordProps {
  detail: IncidentDetail;
  /** 직전 10초 스켈레톤 재생 자리 */
  player: ReactNode;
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
  /** "오탐 취소"(F-INC-09)를 눌렀을 때. 확인 창을 열고 거기서 확인해야 다시 엽니다. 없으면 버튼을 두지 않습니다. */
  onReopen?: () => void;
  /** 닫은 뒤 확인(F-INC-10)·도착 확인(F-INC-11)의 버튼과 그 결과 띠(#136). 위쪽에 둡니다. */
  checkPanel?: ReactNode;
  /** 참이면 아래쪽 "119 신고"를 두지 않습니다. 닫은 뒤 확인 띠가 같은 버튼을 위쪽에 둘 때입니다. */
  hideCall119?: boolean;
  /** 타임라인(요소 6, F-INC-06, #178). 발송·도착·열람·조치 시각과 메모 */
  timeline?: ReactNode;
}

/**
 * ST-031 사건 기록 (명세 05장). 끝난 사건을 다시 보는 화면이라 상세 주소가 없습니다.
 * 결과 분류 칩은 1·2차 배정자와 배정된 사회복지사가 눌러 저장합니다(`OutcomeCard`, #160).
 * 조치 버튼도 없지만, 다른 담당자가 오탐으로 끝낸 사건은 서버가 정한 시간(`call119Until`) 동안 "119 신고" 하나를 둡니다(`recordActionPanel`).
 * 오탐으로 끝난 지 10분 안이면 1·2차(오탐을 누른 본인 포함)에게 "오탐 취소"를 둡니다(F-INC-09, 서버가 준 `reopenUntil`까지).
 */
export function IncidentRecord({ detail, player, onBack, isStale, nowMs, onSelectAction, saveFailure, actionNotice, onReopen, checkPanel, hideCall119, timeline }: IncidentRecordProps) {
  const view = toRecordView(detail);
  const time = (iso: string) => formatKstTime(iso);
  const acted = actedText(detail, time);
  const cameras = cameraLines(detail);
  const recordPanel = recordActionPanel(detail, nowMs);
  const panel = hideCall119 ? { buttons: [], blockedText: null } : recordPanel;
  const call119Line = panel.buttons.some((b) => !b.disabled) ? call119UntilText(detail, time) : null;
  const showReopen = onReopen !== undefined && canReopen(detail, nowMs);
  const { me } = useSession();
  const navigate = useNavigate();
  const reportLink = reportLinkFor(view.report, me?.role);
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
      {checkPanel}
      <ReopenedFromNotice detail={detail} />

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

      {player}

      {/* "도착함"(F-INC-11) 뒤에 이 영역으로 옮겨 갑니다(#136). */}
      <div id={OUTCOME_ANCHOR_ID} tabIndex={-1}>
        <OutcomeCard detail={detail} />
      </div>

      {timeline ? (
        <Card title="타임라인" titleAs="h2">
          {timeline}
        </Card>
      ) : null}

      {call119Line ? <p className="text-fg-subtle">{call119Line}</p> : null}
      <ActionButtons buttons={panel.buttons} onSelect={onSelectAction} />
      {showReopen ? (
        <Button variant="secondary" size="large" onClick={onReopen}>
          오탐 취소
        </Button>
      ) : null}

      {/* 사건 보고서 보기(요소 7): 사건 보고서(`view.report`)가 있을 때만 두고, 여는 곳은 `reportLinkFor`가 정합니다(#1001). */}
      {reportLink ? (
        <Button variant="secondary" size="large" onClick={() => navigate(reportLink)}>
          사건 보고서 보기
        </Button>
      ) : null}
    </AppFrame>
  );
}
