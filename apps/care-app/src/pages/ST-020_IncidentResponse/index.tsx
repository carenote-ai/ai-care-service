import { Alert, AppFrame, Badge, Button, ButtonLink, Card, EmergencyBand, Icon, InfoRows, RingTimer, SplitPane, StatGrid, formatKstTime } from "@ai-care/ui";
import { useState, type ReactNode } from "react";
import type { IncidentDetail } from "../../api/index.js";
import {
  HELP_REQUEST_LINE,
  TYPE_LABEL,
  actionPanel,
  cameraLines,
  contactViewRemaining,
  featureRows,
  genderLabel,
  isLyingCheck,
  lyingLine,
  relativeAgo,
  statusBands,
  stepBadgeTone,
  stepLabel,
  timerInfo,
  isRechecking,
  RECHECK_HINT,
  RECHECK_TEXT,
  type ActionButtonKey,
} from "../../features/incident/view.js";
import { OutcomeCard, isClassifiable } from "../../features/incident/OutcomeCard.js";
import { ReopenedFromNotice } from "../../features/incident/ReopenedFromNotice.js";
import { OUTCOME_ANCHOR_ID } from "../../features/incident/useCheckReply.js";
import { ActionButtons } from "./ActionButtons.js";

export interface IncidentResponseProps {
  detail: IncidentDetail;
  /** 직전 10초 스켈레톤 재생 자리 */
  player: ReactNode;
  /** 앱의 지금 시각(밀리초). 남은 시간과 "3분 전" 표시에만 씁니다. */
  nowMs: number;
  onBack: () => void;
  /** 이 사건 말고 진행 중인 사건 수. 있으면 위쪽에 "다른 사건 n건" 띠를 보입니다. */
  otherIncidentCount: number;
  onShowOtherIncidents: () => void;
  /** 최신 상태를 받지 못해 마지막으로 받은 내용을 보이는 중 */
  isStale: boolean;
  /** 열람 연장 */
  onExtendContactView: () => void;
  isExtending: boolean;
  extendFailed: boolean;
  /** 조치 버튼을 눌렀을 때(#132). 확인 창을 엽니다. */
  onSelectAction?: (key: ActionButtonKey) => void;
  /** 조치를 저장하지 못한 채 확인 창을 닫았을 때 위쪽에 보이는 "저장하지 못했습니다" 띠(명세 05장 ST-020 "저장 실패") */
  saveFailure?: { text: string; onRetry: () => void } | null;
  /** 서버의 409·403에 따라 화면을 바꾼 까닭 */
  actionNotice?: { tone: "warning" | "danger"; text: string } | null;
  /** 실시간 영역(남은 열람 시간·연장, #183). 1·2차가 아닌 배정 담당자(조회만)에게는 보이지 않습니다(명세 05장 ST-020 "조회만"). */
  live?: ReactNode;
  /** 도착 확인(F-INC-11, #136)의 버튼과 그 결과 띠. 위쪽에 둡니다. */
  checkPanel?: ReactNode;
  /** "상태 확인됨"을 눌렀을 때(F-ESC-10). 없으면 버튼을 그리지 않습니다. */
  onConfirmState?: () => void;
  /** "상태 확인됨"의 결과 띠 */
  stateNotice?: { tone: "success" | "info" | "warning"; text: string } | null;
  /** 타임라인과 메모 추가(요소 9, F-INC-06, #178). 접힌 영역으로 둡니다. */
  timeline?: ReactNode;
}

/** 남은 시간 막대의 비율. 서버가 한 단계의 전체 시간을 주지 않아, 이 마감을 처음 본 때의 남은 시간을 100%로 둡니다(막대는 꾸밈). */
function useCountdownRatio(dueMs: number | null, nowMs: number): number {
  const [base, setBase] = useState<{ dueMs: number; total: number } | null>(null);
  if (dueMs !== null && base?.dueMs !== dueMs) setBase({ dueMs, total: Math.max(1000, dueMs - nowMs) });
  if (dueMs === null || base === null || base.dueMs !== dueMs) return 1;
  return Math.max(0, dueMs - nowMs) / base.total;
}

/** 재생 자리가 없는 도움 요청 형태의 배치. PC에서도 왼쪽 빈 칸 없이 한 줄로 쌓고 `side`는 그리지 않습니다(#1033). */
function StackPane({ primary, secondary }: { primary: ReactNode; side: ReactNode; secondary: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      {primary}
      {secondary}
    </div>
  );
}

/**
 * ST-020 사건 대응 (명세 05장). 위쪽 정보, 남은 시간, 체인 상태 띠, 대상자 요약, 의심 점수, 보호자 상태, 조치 버튼 자리입니다.
 * 실시간 영역은 남은 열람 시간과 연장(#183), 스켈레톤 보기(#184)가 있고, 영상(#185)은 아직 없습니다.
 */
export function IncidentResponse(props: IncidentResponseProps) {
  const { detail, nowMs, onBack, otherIncidentCount, onShowOtherIncidents, isStale } = props;
  const time = (iso: string) => formatKstTime(iso);
  const timer = timerInfo(detail, nowMs);
  const ratio = useCountdownRatio(timer?.dueMs ?? null, nowMs);
  const bands = statusBands(detail, time);
  const panel = actionPanel(detail, time, nowMs);
  const remaining = contactViewRemaining(detail, nowMs);
  const { recipient } = detail;
  const step = stepLabel(detail);
  const cameras = cameraLines(detail);
  const features = featureRows(detail.detection.features);
  // 누움 확인 형태(F-INC-08)는 남은 시간 막대 대신 "거실에서 12분째 누워 계십니다"를 크게 보입니다.
  const lyingText = isLyingCheck(detail) ? lyingLine(detail, nowMs) : null;
  // 도움 요청 형태(F-DET-05)는 점수 대신 "도움 요청 버튼을 눌렀습니다. 119에 신고합니다"를 크게 보이고, 낙상 전후 재생 자리를 두지 않습니다(#1033).
  const isHelpRequest = detail.type === "HELP_REQUEST";
  const headline = isHelpRequest ? HELP_REQUEST_LINE : lyingText;
  const Pane = isHelpRequest ? StackPane : SplitPane;

  const addressText = recipient.addressError
    ? "주소를 불러오지 못했습니다"
    : [recipient.addressRegion, recipient.addressDetail].filter(Boolean).join(" ");

  return (
    <AppFrame
      wide
      title="사건 대응"
      onBack={onBack}
      banner={
        otherIncidentCount > 0 ? <EmergencyBand onClick={onShowOtherIncidents}>다른 사건 {otherIncidentCount}건</EmergencyBand> : undefined
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="danger">
          {TYPE_LABEL[detail.type]}
        </Badge>
        {step ? (
          <Badge tone={stepBadgeTone(detail, step)}>
            {step}
          </Badge>
        ) : null}
        {detail.isTest ? (
          <Badge tone="gray">
            테스트
          </Badge>
        ) : null}
      </div>

      {isStale ? <Alert tone="warning">최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 보여 줍니다.</Alert> : null}

      {props.saveFailure ? (
        <Alert tone="danger">
          <div className="flex flex-col gap-3">
            <span>{props.saveFailure.text}</span>
            <Button variant="danger" size="medium" onClick={props.saveFailure.onRetry}>
              재시도
            </Button>
          </div>
        </Alert>
      ) : null}
      {props.actionNotice ? <Alert tone={props.actionNotice.tone}>{props.actionNotice.text}</Alert> : null}
      {props.stateNotice ? <Alert tone={props.stateNotice.tone}>{props.stateNotice.text}</Alert> : null}
      {props.checkPanel}
      <ReopenedFromNotice detail={detail} />

      {headline ? (
        <p role="status" className="text-heading font-bold text-fg-strong">
          {headline}
        </p>
      ) : null}

      {timer ? (
        <>
          <RingTimer
            tone="danger"
            ratio={ratio}
            seconds={Math.max(0, Math.ceil((timer.dueMs - nowMs) / 1000))}
            label={timer.prefix}
            time={timer.left}
            sub={timer.after}
            ariaLabel={timer.label}
          />
          {timer.hint ? <Alert tone="info">{timer.hint}</Alert> : null}
        </>
      ) : null}

      {(detail.status === "NOTIFYING_1ST" || detail.status === "NOTIFYING_2ND") && isRechecking(detail.chain) ? (
        <Alert tone="info">
          <div className="flex flex-col gap-1">
            <strong>{RECHECK_TEXT}</strong>
            <span>{RECHECK_HINT}</span>
          </div>
        </Alert>
      ) : null}

      {bands.map((band) => (
        <Alert key={band.id} tone={band.tone} iconName={band.icon}>
          <div className="flex flex-col gap-3">
            <span>{band.text}</span>
            {band.call ? (
              <ButtonLink href="tel:119" variant="danger" size="medium">
                119에 전화하기
              </ButtonLink>
            ) : null}
            {band.confirmState && props.onConfirmState ? (
              <Button variant="secondary" size="medium" onClick={props.onConfirmState}>
                상태 확인됨
              </Button>
            ) : null}
          </div>
        </Alert>
      ))}

      <Pane
        primary={
          <>
            <Card title="대상자" titleAs="h2">
              <InfoRows
                label="대상자 요약"
                rows={[
                  { label: "성명", value: <strong className="text-fg-strong">{recipient.name}</strong> },
                  { label: "나이·성별", value: `${recipient.age}세 ${genderLabel(recipient.gender)}`.trim() },
                  // 카메라가 없는 사건(대상자 폰의 도움 요청 등)은 빈 줄을 두지 않습니다(#1033).
                  ...(cameras.length > 0
                    ? [
                        {
                          label: "카메라",
                          value: (
                            <>
                              {cameras.map((c) => (
                                <div key={c.label}>
                                  {c.label}
                                  {c.isTracking ? " (지금 좌표가 잡힘)" : ""}
                                </div>
                              ))}
                            </>
                          ),
                        },
                      ]
                    : []),
                  { label: "감지", value: `${time(detail.detectedAt)} (${relativeAgo(detail.detectedAt, nowMs)})` },
                  { label: "주소", value: addressText },
                ]}
              />
              {recipient.phone ? (
                <ButtonLink href={`tel:${recipient.phone}`} size="medium" variant="secondary" className="cn-act-gray">
                  전화 걸기
                </ButtonLink>
              ) : null}
            </Card>

            {/* 누움 사건은 의심 점수가 없고 누움 기준을 채운 사실로 대신합니다(명세 03 F-INC-08). 도움 요청도 점수 대신 위쪽 문장을 보입니다(05장 "도움 요청 형태"). */}
            {detail.type === "LYING_LONG" || isHelpRequest ? null : (
            <Card title="의심 점수" titleAs="h2">
              {detail.detection.score !== null ? (
                <>
                  <p className="text-heading font-bold text-fg-strong">{`${detail.detection.score} / 100점`}</p>
                  {/* 측정값은 서버가 준 만큼만 칸으로 보입니다. 없으면 점수만 보입니다(명세 05장 ST-020 요소 4). */}
                  {features.length > 0 ? <StatGrid label="특징별 측정값" items={features.map((row) => ({
                        label: row.label,
                        value: row.amount,
                        unit: row.unit ?? undefined,
                      }))} /> : null}
                </>
              ) : (
                <p className="text-fg-subtle">점수를 받지 못했습니다</p>
              )}
            </Card>
            )}
          </>
        }
        side={props.player}
        secondary={
          <>
            {panel.viewOnly ? null : props.live}

            {detail.guardian.isAlertEnabled ? (
              <Card title="보호자" titleAs="h2">
                <p>{detail.guardian.readAt ? `보호자 확인함 ${time(detail.guardian.readAt)}` : "보호자 미확인"}</p>
              </Card>
            ) : null}

            {panel.viewOnly ? (
              <Alert tone="info" title="1·2차 담당자가 아니어서 조치할 수 없습니다">
                {detail.assignees && detail.assignees.length > 0 ? (
                  <ul>
                    {[...detail.assignees]
                      .sort((a, b) => a.order - b.order)
                      .map((a) => (
                        <li key={a.order}>
                          {a.order}차 담당자 {a.name}
                        </li>
                      ))}
                  </ul>
                ) : null}
              </Alert>
            ) : null}

            {panel.actedText ? (
              <Alert tone="info">
                <div className="flex flex-col gap-3">
                  <span>{panel.actedText}</span>
                  {remaining ? <span className="font-bold">{remaining}</span> : null}
                  {detail.myPermissions.canExtendContactView ? (
                    <Button variant="secondary" size="medium" onClick={props.onExtendContactView} disabled={props.isExtending}>
                      30분 연장
                    </Button>
                  ) : null}
                  {props.extendFailed ? <span role="alert">시간을 늘리지 못했습니다. 잠시 뒤 다시 시도해 주세요.</span> : null}
                </div>
              </Alert>
            ) : null}

            {panel.blockedText ? <p className="text-fg-subtle">{panel.blockedText}</p> : null}

            {/* 대응 중(조치로 끝난 뒤 열람 시간 안)에는 결과 분류를 여기서도 고릅니다(명세 03 F-INC-04 2번, `ST-031`과 같은 부품). */}
            {/* "도착함"(F-INC-11) 뒤에 이 영역으로 옮겨 갑니다(#136). */}
            {isClassifiable(detail) ? (
              <div id={OUTCOME_ANCHOR_ID} tabIndex={-1}>
                <OutcomeCard detail={detail} />
              </div>
            ) : null}

            {/* 타임라인(요소 9, `P1`): 접힌 영역. 발송·도착·열람·조치 시각과 메모 추가(F-INC-06). */}
            {props.timeline ? (
              <Card title="타임라인" titleAs="h2">
                <details className="cn-disclosure">
                  <summary>
                    시간순 기록 펼치기
                    <Icon name="angle" />
                  </summary>
                  <div className="pt-3">{props.timeline}</div>
                </details>
              </Card>
            ) : null}
          </>
        }
      />
      {/* 조치 버튼 줄은 화면 본문의 맨 아래(바닥, 양옆 꽉 참)에 둡니다. 칸 안에 두면 줄이 중간에 떠 있어 어색했습니다(12/22 사용자 지적). */}
      <ActionButtons buttons={panel.buttons} onSelect={props.onSelectAction} />
    </AppFrame>
  );
}
