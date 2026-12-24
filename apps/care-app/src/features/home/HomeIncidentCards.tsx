import { IncidentCard, formatKstTime, type IncidentCardProps } from "@ai-care/ui";
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import type { IncidentListItem } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useCountdownRatios } from "../emergency/countdown.js";
import { cardGroup, formatRemaining, type CardGroup } from "../emergency/order.js";
import { isRechecking, RECHECK_TEXT } from "../incident/view.js";
import { useNowMs } from "../incident/useNowMs.js";
import { useIncidentList } from "../incidentList/queries.js";
import { DEFAULT_FILTERS } from "../incidentList/filters.js";
import { groupIncidents } from "../incidentList/view.js";

/** 카드 제목. 긴급 창(ST-010)과 같은 글자입니다(누움은 "누움 확인 요청"). */
const TYPE_LABEL: Record<IncidentListItem["type"], string> = { FALL: "낙상 의심", HELP_REQUEST: "도움 요청", LYING_LONG: "누움 확인 요청" };

const TONE: Record<CardGroup, IncidentCardProps["tone"]> = { DANGER: "danger", UNOBSERVED: "danger", LYING: "warning", RECOVERY: "success" };

/**
 * CW-010 사건 카드(명세 05장 CW-010 2번, 04 F-MON-02). 긴급 창(ST-010)과 같은 `IncidentCard`를 작게 쌓습니다.
 * 진행 중은 ST-010과 같은 순서(위험 지속, 상태를 볼 수 없음, 누움 확인, 회복 확인 대기, 같은 묶음 안에서는 남은 시간이 짧은 순),
 * 그 아래에 대응 중(현장 대응·119 신고 뒤, 서버가 준 `contactViewUntil` 전) 회색 카드를 둡니다. 시간이 지나면 카드는 사라집니다.
 * 받는 곳은 사건 목록(`GET /incidents`)이라 사건이 바뀌면(`INCIDENT_UPDATED`) 새로 고침 없이 다시 받습니다.
 */
export function HomeIncidentCards({ layout = "stack" }: { layout?: "stack" | "row" } = {}) {
  const navigate = useNavigate();
  const list = useIncidentList(DEFAULT_FILTERS);
  const nowMs = useNowMs(true);
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const groups = useMemo(() => groupIncidents(items, nowMs), [items, nowMs]);
  const dues = groups.active.flatMap((item) => {
    const due = !isRechecking(item.chain) && item.chain?.dueAt ? Date.parse(item.chain.dueAt) : NaN;
    return Number.isNaN(due) ? [] : [{ key: item.id, dueMs: due }];
  });
  const ratios = useCountdownRatios(dues, nowMs);
  const dueByKey = new Map(dues.map((d) => [d.key, d.dueMs]));
  if (groups.active.length + groups.responding.length === 0) return null;

  const open = (item: IncidentListItem) => () => navigate(ROUTES.incident(item.id));
  return (
    // `row`: 사회복지사 대시보드(SW-010)는 사건 카드를 요약 줄 아래에 가로로 둡니다(명세 05장 SW-010, 회의1201).
    <section className={layout === "row" ? "grid gap-3 md:grid-cols-2 xl:grid-cols-3" : "flex flex-col gap-3"} aria-label="사건">
      {groups.active.map((item) => {
        const group = cardGroup(item);
        const dueMs = dueByKey.get(item.id);
        const badge = group === "UNOBSERVED" ? "상태를 볼 수 없음" : group === "RECOVERY" ? "확인 필요" : undefined;
        return (
          <IncidentCard
            key={item.id}
            tone={TONE[group]}
            size="compact"
            title={TYPE_LABEL[item.type]}
            badge={badge}
            name={item.recipient.name}
            detectedAt={formatKstTime(item.detectedAt)}
            remaining={dueMs === undefined ? undefined : formatRemaining(dueMs, nowMs)}
            remainingSeconds={dueMs === undefined ? undefined : Math.max(0, Math.ceil((dueMs - nowMs) / 1000))}
            remainingLabel={group === "UNOBSERVED" ? "119까지" : "조치까지"}
            ratio={ratios.get(item.id)}
            icon={group === "RECOVERY" ? "wave" : undefined}
            message={isRechecking(item.chain) ? `${RECHECK_TEXT}.` : undefined}
            actionLabel="확인하기"
            actionAriaLabel={`${item.recipient.name} 님 ${TYPE_LABEL[item.type]} 확인하기`}
            onAction={open(item)}
          />
        );
      })}
      {groups.responding.map((item) => (
        <IncidentCard
          key={item.id}
          tone="info"
          size="compact"
          title={TYPE_LABEL[item.type]}
          badge="대응 중"
          name={item.recipient.name}
          detectedAt={formatKstTime(item.detectedAt)}
          actionLabel="확인하기"
          actionAriaLabel={`${item.recipient.name} 님 ${TYPE_LABEL[item.type]} 대응 중 확인하기`}
          onAction={open(item)}
        />
      ))}
    </section>
  );
}
