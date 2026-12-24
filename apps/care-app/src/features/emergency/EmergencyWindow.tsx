import { Button, IncidentCard, Modal, formatKstTime, type IncidentCardProps } from "@ai-care/ui";
import { useEffect, useMemo, useState } from "react";
import type { IncidentSummary } from "../../api/index.js";
import { afterText, isRechecking, isStaffConfirmed, RECHECK_TEXT, staffConfirmedText } from "../incident/view.js";
import { useCountdownRatios } from "./countdown.js";
import { cardGroup, formatRemaining, sortCards, type CardGroup, type EmergencyCard } from "./order.js";

export const TYPE_LABEL: Record<IncidentSummary["type"], string> = {
  FALL: "낙상 의심",
  HELP_REQUEST: "도움 요청",
  LYING_LONG: "누움 확인 요청",
};

const TONE: Record<CardGroup, IncidentCardProps["tone"]> = {
  DANGER: "danger",
  UNOBSERVED: "danger",
  LYING: "warning",
  RECOVERY: "success",
};

/** 창이 떠 있는 동안 1초마다 지금 시각을 바꿉니다. 남은 시간 표시에만 쓰고, 마감 판단은 서버가 합니다. */
function useNowMs(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export interface EmergencyWindowProps {
  open: boolean;
  cards: readonly EmergencyCard[];
  /** 보호자는 같은 창을 "확인이 필요합니다" 문구로 보고, 카메라 위치와 남은 시간은 보지 않습니다(명세 05장 ST-010). */
  isGuardian: boolean;
  /** 서버가 준 알림 본문(사건 ID별). 받은 카드에만 있고, 없으면 앱의 기본 글자만 보입니다(`GET /notifications/{id}`, 명세 03 F-ESC-01). */
  messages?: ReadonlyMap<string, string>;
  onConfirm: (incidentId: string) => void;
  onLater: () => void;
}

/**
 * ST-010 긴급 알림 창. 화면 전체를 덮고, 진행 중인 사건을 카드로 쌓습니다.
 * 한 건이면 카드가 화면을 채우고, 여러 건이면 같은 카드를 작게 쌓습니다. 남은 시간은 고리와 글자로 보입니다(`CountRing`).
 * 초점 가두기·Esc·화면 읽기 이름은 `Modal`(#83 `ConfirmDialog`와 같은 부품)이 맡고, Esc는 "나중에"와 같습니다.
 */
export function EmergencyWindow({ open, cards, isGuardian, messages, onConfirm, onLater }: EmergencyWindowProps) {
  const now = useNowMs(open);
  const sorted = useMemo(() => sortCards(cards), [cards]);
  const single = sorted.length === 1;
  const dues = sorted.flatMap((card) => {
    // 담당자가 상태를 확인한 사건은 남은 시간을 보이지 않고 확인 문구를 보입니다(재통보 마감은 담당자가 할 일의 기한이 아닙니다).
    const staffConfirmed = card.detail ? isStaffConfirmed(card.detail) : false;
    // 재확인 중인 마감도 결과가 "판정 불가"면 다시 잡히므로 보이지 않습니다(#1160).
    const due = !isGuardian && !staffConfirmed && !isRechecking(card.detail?.chain) && card.detail?.chain?.dueAt ? Date.parse(card.detail.chain.dueAt) : NaN;
    return Number.isNaN(due) ? [] : [{ key: card.incidentId, dueMs: due }];
  });
  const ratios = useCountdownRatios(dues, now);
  const dueByKey = new Map(dues.map((d) => [d.key, d.dueMs]));
  const items = sorted.map((card) => {
    const { detail } = card;
    const group = cardGroup(detail);
    const dueMs = dueByKey.get(card.incidentId);
    const place = !isGuardian ? (detail?.cameras?.find((c) => c.isTracking) ?? detail?.cameras?.[0])?.label : undefined;
    const confirmedAt = !isGuardian && detail && isStaffConfirmed(detail) && detail.recovery ? formatKstTime(detail.recovery.at) : undefined;
    const badge = group === "UNOBSERVED" ? "상태를 볼 수 없음" : group !== "RECOVERY" ? undefined : confirmedAt ? "상태 확인됨" : "움직임 확인";
    const movedAt = detail ? formatKstTime(detail.detectedAt) : undefined;
    const rechecking = !isGuardian && isRechecking(detail?.chain);
    return (
      <IncidentCard
        key={card.incidentId}
        tone={TONE[group]}
        size={single ? "large" : "compact"}
        title={detail ? TYPE_LABEL[detail.type] : "긴급 사건"}
        badge={single ? undefined : badge}
        pill={single ? (isGuardian ? "담당자에게 알렸습니다" : (badge ?? "즉시 확인이 필요합니다")) : undefined}
        name={detail ? detail.recipient.name : card.failed ? "사건 정보를 불러오지 못했습니다" : "사건 정보를 불러오는 중입니다"}
        place={place}
        detectedAt={movedAt}
        remaining={dueMs === undefined ? undefined : formatRemaining(dueMs, now)}
        remainingSeconds={dueMs === undefined ? undefined : Math.max(0, Math.ceil((dueMs - now) / 1000))}
        remainingLabel={group === "UNOBSERVED" ? "119까지" : "조치까지"}
        after={dueMs !== undefined && detail?.chain ? afterText(detail.chain) : undefined}
        ratio={ratios.get(card.incidentId)}
        icon={confirmedAt ? "check" : group === "RECOVERY" ? "wave" : undefined}
        note={
          single && dueMs === undefined
            ? isGuardian
              ? "담당자가 상태를 확인하고 있습니다."
              : confirmedAt
                ? `${staffConfirmedText(confirmedAt)}.`
              : rechecking
                ? `${RECHECK_TEXT}.`
              : group === "RECOVERY"
                ? `움직임이 다시 확인되었습니다(${movedAt ?? ""}).`
                : undefined
            : undefined
        }
        // 작은 카드는 `note`를 그리지 않아 재확인 문구를 알림 본문 자리에 둡니다.
        message={rechecking && !single ? `${RECHECK_TEXT}.` : messages?.get(card.incidentId)}
        actionLabel="확인하기"
        onAction={() => onConfirm(card.incidentId)}
      />
    );
  });
  return (
    <Modal
      open={open && sorted.length > 0}
      fullScreen
      role="alertdialog"
      title={
        <>
          <span className="cn-pulse" aria-hidden="true" />
          {isGuardian ? "확인이 필요합니다" : "긴급 알림"}
          {single ? null : (
            <span className="cn-wincount" aria-hidden="true">
              {sorted.length}건
            </span>
          )}
        </>
      }
      showClose={false}
      onClose={onLater}
      actions={
        <>
          <Button variant="tertiary" size="medium" className="cn-later" onClick={onLater}>
            나중에
          </Button>
          {single ? null : <p className="cn-later-hint">닫아도 화면 위에 진행 중 사건이 남습니다.</p>}
        </>
      }
    >
      {/* 새 사건이 더해질 때 화면 낭독기가 건수를 다시 읽습니다. */}
      <p role="status" aria-label="긴급 사건 수" className="sr-only">
        긴급 사건 {sorted.length}건이 있습니다.
      </p>
      {single ? <div className="cn-alertone">{items}</div> : <div className="cn-alertlist">{items}</div>}
    </Modal>
  );
}
