import { Badge, CountRing, ListRow, formatKstDate, formatKstTime, shortTime, type CountRingTone } from "@ai-care/ui";
import { Link } from "react-router-dom";
import type { IncidentListItem } from "../../api/index.js";
import { cardGroup, formatRemaining, type CardGroup } from "../../features/emergency/order.js";
import { isRechecking, TYPE_LABEL } from "../../features/incident/view.js";
import { actionText, cameraText, emergencyCallBadge, outcomeText, statusText } from "../../features/incidentList/view.js";
import { ROUTES } from "../../routes.js";

export type RowKind = "ACTIVE" | "RESPONDING" | "PAST";

export interface IncidentRowProps {
  item: IncidentListItem;
  kind: RowKind;
  /** 앱의 지금 시각(밀리초). 남은 시간 표시에만 씁니다. */
  nowMs: number;
  /** 남은 시간 고리의 비율(0~1). 모르면 옅은 고리만 그립니다. */
  ratio?: number;
}

const TONE: Record<CardGroup, CountRingTone> = { DANGER: "danger", UNOBSERVED: "danger", LYING: "warning", RECOVERY: "success" };

/**
 * 사건 목록의 한 줄(명세 05장 ST-030): 종류 배지, 대상자 성명, 감지 시각, 카메라 위치, 상태, 조치, 결과 분류, "테스트" 배지.
 * 119 접수 기록이 있으면 상태와 상관없이 119 배지("119 신고됨" 또는 "119 접수 확인 필요")를 둡니다(#374, 부록 B 278번).
 * 진행 중·대응 중은 카드 한 장에 왼쪽 남은 시간 고리를 두고, 지난 사건은 날짜별 카드 안의 한 줄입니다.
 * 모두 `/incidents/:id`로 가고, `ST-020`과 `ST-031` 가운데 어느 화면이 열리는지는 서버의 `view`가 정합니다.
 * 목록 응답에는 상세 주소와 전화번호가 없으므로 이 줄도 보이지 않습니다.
 */
/** 결과 칩 색: 실제 낙상은 빨강, 분류 전은 주황(확인할 것), 오탐·기타는 회색 */
function outcomeTone(item: IncidentListItem): "danger" | "warning" | "gray" {
  if (item.outcome === "REAL_FALL") return "danger";
  if (!item.outcome) return "warning";
  return "gray";
}

/** 진행 중·대응 중 카드의 감지 시각. 오늘이 아니면 날짜를 앞에 붙입니다(예: `12월 21일 09:37`). 날짜는 한국 시간 기준입니다. */
function detectedText(detectedAt: string, nowMs: number): string {
  const day = formatKstDate(detectedAt);
  const time = formatKstTime(detectedAt);
  if (day === "-" || day === formatKstDate(new Date(nowMs).toISOString())) return time;
  return `${day.replace(/^\d+년 /, "")} ${time}`;
}

export function IncidentRow({ item, kind, nowMs, ratio }: IncidentRowProps) {
  const status = statusText(item);
  const call119 = emergencyCallBadge(item);
  const camera = cameraText(item);
  const name = (
    <>
      <span>{item.recipient.name}</span> 님
    </>
  );
  const chips = (
    <>
      <Badge tone="gray">{TYPE_LABEL[item.type]}</Badge>
      {call119 ? <Badge tone="danger">{call119}</Badge> : null}
      {item.status === "RECOVERY_PENDING" ? <Badge tone="warning">확인 필요</Badge> : null}
      {item.isTest ? <Badge tone="gray">테스트</Badge> : null}
    </>
  );
  const common = { as: Link, to: ROUTES.incident(item.id), name, chips, chipsBelow: true } as const;

  if (kind === "PAST") {
    const outcome = outcomeText(item);
    const action = actionText(item);
    return (
      <ListRow
        {...common}
        result={status}
        meta={
          <>
            <span className="cn-listrow-line">
              {formatKstTime(item.detectedAt)}
              {camera ? ` · ${camera}` : null}
            </span>
            {/* 조치와 결과는 이름표(조치·결과)를 붙여 한 줄에 두고, 위 줄과 4px 띄웁니다(12/22 사용자 지적: "조치 현장 대응 오탐"으로 읽힘). */}
            <span className="cn-listrow-line cn-listrow-action">
              {action ? (
                item.action ? (
                  <>
                    <span className="cn-listrow-key">조치</span> <b>{action}</b>
                  </>
                ) : (
                  <b>{action}</b>
                )
              ) : null}
              {outcome ? (
                // 결과는 칩으로 둡니다(12/21 사용자 결정).
                <>
                  <span className="cn-listrow-key cn-listrow-key-result" aria-hidden="true" />
                  <Badge tone={outcomeTone(item)} className="cn-listrow-outcome">
                    <span className="sr-only">결과 </span>
                    {outcome}
                  </Badge>
                </>
              ) : null}
            </span>
          </>
        }
      />
    );
  }

  // 진행 중: 남은 시간이 있으면 고리 안에 숫자, 없으면 물결 표시. 대응 중은 색을 쓰지 않는 회색 고리입니다.
  const group = cardGroup(item);
  const tone: CountRingTone = kind === "RESPONDING" ? "info" : TONE[group];
  const rechecking = kind === "ACTIVE" && isRechecking(item.chain);
  const dueMs = kind === "ACTIVE" && !rechecking && item.chain?.dueAt ? Date.parse(item.chain.dueAt) : NaN;
  const hasTimer = !Number.isNaN(dueMs);
  const remainingSec = hasTimer ? Math.max(0, Math.ceil((dueMs - nowMs) / 1000)) : 0;
  const label = item.chain?.timer === "UNOBSERVED" ? "119까지" : "조치까지";
  const state = kind === "RESPONDING" ? "대응 중" : status;
  // 상태 글자가 칩과 같은 말("119 신고됨")이면 글자는 빼고 칩만 남깁니다. 남은 시간은 그대로 보입니다.
  const stateText = call119 && state === call119 ? null : state;
  return (
    <ListRow
      {...common}
      variant="now"
      tone={tone}
      leading={<CountRing size={48} ratio={hasTimer ? ratio : undefined} text={hasTimer ? shortTime(remainingSec) : undefined} icon="wave" />}
      state={
        stateText || hasTimer || rechecking ? (
          <>
            {stateText}
            {stateText && hasTimer ? " · " : null}
            {hasTimer ? `${label} ${formatRemaining(dueMs, nowMs)}` : null}
            {stateText && rechecking ? " · " : null}
            {rechecking ? "재확인 중" : null}
          </>
        ) : undefined
      }
      meta={
        <>
          {detectedText(item.detectedAt, nowMs)} 감지{camera ? ` · ${camera}` : null}
          {kind === "RESPONDING" ? <> · {actionText(item)}</> : null}
        </>
      }
    />
  );
}
