import { Button, IncidentCard, Modal, formatKstTime, type IncidentCardProps } from "@ai-care/ui";
import { useEffect, useMemo, useState } from "react";
import type { IncidentSummary } from "../../api/index.js";
import { cardGroup, formatRemaining, sortCards, type CardGroup, type EmergencyCard } from "./order.js";

const TYPE_LABEL: Record<IncidentSummary["type"], string> = {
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
  onConfirm: (incidentId: string) => void;
  onLater: () => void;
}

/**
 * ST-010 긴급 알림 창. 화면 전체를 덮고, 진행 중인 사건을 카드로 쌓습니다.
 * 초점 가두기·Esc·화면 읽기 이름은 `Modal`(#83 `ConfirmDialog`와 같은 부품)이 맡고, Esc는 "나중에"와 같습니다.
 */
export function EmergencyWindow({ open, cards, isGuardian, onConfirm, onLater }: EmergencyWindowProps) {
  const now = useNowMs(open);
  const sorted = useMemo(() => sortCards(cards), [cards]);
  const size = sorted.length === 1 ? "large" : "compact";
  return (
    <Modal
      open={open && sorted.length > 0}
      fullScreen
      role="alertdialog"
      title={isGuardian ? "확인이 필요합니다" : "긴급 알림"}
      showClose={false}
      onClose={onLater}
      actions={
        <Button variant="secondary" size="medium" onClick={onLater}>
          나중에
        </Button>
      }
    >
      {/* 새 사건이 더해질 때 화면 낭독기가 건수를 다시 읽습니다. */}
      <p role="status" aria-label="긴급 사건 수" className="sr-only">
        긴급 사건 {sorted.length}건이 있습니다.
      </p>
      {sorted.map((card) => {
        const { detail } = card;
        const group = cardGroup(detail);
        const dueAt = !isGuardian && detail?.chain?.dueAt ? Date.parse(detail.chain.dueAt) : NaN;
        const place = !isGuardian ? (detail?.cameras?.find((c) => c.isTracking) ?? detail?.cameras?.[0])?.label : undefined;
        return (
          <IncidentCard
            key={card.incidentId}
            tone={TONE[group]}
            size={size}
            title={detail ? TYPE_LABEL[detail.type] : "긴급 사건"}
            badge={group === "UNOBSERVED" ? "상태를 볼 수 없음" : group === "RECOVERY" ? "움직임 확인" : undefined}
            name={detail ? detail.recipient.name : card.failed ? "사건 정보를 불러오지 못했습니다" : "사건 정보를 불러오는 중입니다"}
            place={place}
            detectedAt={detail ? formatKstTime(detail.detectedAt) : undefined}
            remaining={Number.isNaN(dueAt) ? undefined : formatRemaining(dueAt, now)}
            actionLabel="확인하기"
            onAction={() => onConfirm(card.incidentId)}
          />
        );
      })}
    </Modal>
  );
}
