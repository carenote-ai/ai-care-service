// 긴급 창(ST-010)의 카드 묶음과 순서. 명세 05장 ST-010, 03 F-NTF-02 "여러 사건이 동시에 있을 때".
import type { IncidentStatus } from "@ai-care/contracts";
import type { IncidentSummary } from "../../api/index.js";

/** 창에 쌓는 카드 하나. 상세를 받지 못했으면 `detail`이 `null`입니다(놓치지 않으려고 카드는 만듭니다). */
export interface EmergencyCard {
  incidentId: string;
  detail: IncidentSummary | null;
  /** 상세 조회가 실패했음(받는 중이면 `undefined`). 카드는 남기고 글자로 알립니다. */
  failed?: boolean;
}

/**
 * 카드 묶음(위에서 아래 순서).
 * - `DANGER` 위험 지속: 진행 중인 낙상·도움 요청 (상세를 모르는 카드도 여기)
 * - `UNOBSERVED` 상태를 볼 수 없음
 * - `LYING` 누움 확인 요청: 명세가 순서를 정하지 않아 위험 지속·상태를 볼 수 없음 뒤, 회복 확인 대기 앞에 둠(PR 본문에 적음)
 * - `RECOVERY` 회복 확인 대기
 */
export type CardGroup = "DANGER" | "UNOBSERVED" | "LYING" | "RECOVERY";

const GROUP_ORDER: Record<CardGroup, number> = { DANGER: 0, UNOBSERVED: 1, LYING: 2, RECOVERY: 3 };

/** 체인이 진행 중인 상태. 119로 넘어갔거나 끝난 사건의 카드는 창에서 뺍니다. */
export function isActiveStatus(status: IncidentStatus): boolean {
  return status === "NOTIFYING_1ST" || status === "NOTIFYING_2ND" || status === "RECOVERY_PENDING";
}

export function cardGroup(detail: IncidentSummary | null): CardGroup {
  if (!detail) return "DANGER";
  if (detail.status === "RECOVERY_PENDING") return "RECOVERY";
  if (detail.chain?.timer === "UNOBSERVED") return "UNOBSERVED";
  if (detail.type === "LYING_LONG") return "LYING";
  return "DANGER";
}

function dueMs(card: EmergencyCard): number {
  const dueAt = card.detail?.chain?.dueAt;
  const ms = dueAt ? Date.parse(dueAt) : NaN;
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function detectedMs(card: EmergencyCard): number {
  const ms = card.detail ? Date.parse(card.detail.detectedAt) : NaN;
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/** 묶음 순서, 같은 묶음 안에서는 남은 시간이 짧은 순(마감을 모르면 맨 아래, 서로는 감지가 이른 순). 원래 배열은 바꾸지 않습니다. */
export function sortCards(cards: readonly EmergencyCard[]): EmergencyCard[] {
  return [...cards].sort((a, b) => {
    const byGroup = GROUP_ORDER[cardGroup(a.detail)] - GROUP_ORDER[cardGroup(b.detail)];
    if (byGroup !== 0) return byGroup;
    const da = dueMs(a);
    const db = dueMs(b);
    if (da !== db) return da < db ? -1 : 1;
    const ta = detectedMs(a);
    const tb = detectedMs(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return 0;
  });
}

/** `m:ss`. 마감이 지났으면 `0:00`. 화면 표시용이고 마감 판단은 서버가 합니다(명세 06장 3-4). */
export function formatRemaining(dueAtMs: number, nowMs: number): string {
  const total = Math.max(0, Math.ceil((dueAtMs - nowMs) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
