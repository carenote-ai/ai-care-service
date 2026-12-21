// 사건 목록(ST-030)의 묶음과 줄 글자(명세 05장 ST-030, 03 F-INC-05).
// 순서와 "대응 중" 판단은 서버 응답의 값으로 합니다: 진행 중은 상태, 대응 중은 `myPermissions.contactViewUntil`입니다.
// 앱의 시계는 그 시각이 지났을 때 줄을 "지난 사건"으로 내리는 데만 씁니다(화면 전환용. 열람 권한은 서버가 정함).
import type { IncidentOutcome, IncidentStatus } from "@ai-care/contracts";
import type { IncidentListItem } from "../../api/index.js";
import { isActiveStatus, sortCards } from "../emergency/order.js";
import { ACTION_LABEL, CALL119_ACCEPTED_LABEL, CLOSE_METHOD_LABEL, call119Badge, call119LabelWithoutRecord } from "../incident/view.js";

export interface IncidentGroups {
  /** 진행 중: 긴급 창(ST-010)과 같은 순서(위험 지속, 상태를 볼 수 없음, 누움 확인, 회복 확인 대기) */
  active: IncidentListItem[];
  /** 대응 중: 현장 대응·119 신고로 끝났고 서버가 준 `contactViewUntil` 전. 서버가 준 순서 그대로 */
  responding: IncidentListItem[];
  /** 지난 사건: 최신순 */
  past: IncidentListItem[];
}

/** 같은 사건이 쪽이 겹쳐 두 번 오면 나중에 받은 것만 남깁니다(순서는 처음 나온 자리). */
export function dedupeById(items: readonly IncidentListItem[]): IncidentListItem[] {
  const byId = new Map<string, IncidentListItem>();
  for (const item of items) byId.set(item.id, item);
  return [...byId.values()];
}

function detectedMs(item: IncidentListItem): number {
  const ms = Date.parse(item.detectedAt);
  return Number.isNaN(ms) ? 0 : ms;
}

/** 대응 중인가: 진행 중이 아니고, 서버가 대응 화면(`RESPONSE`)과 마지막 시각을 줬고, 그 시각 전 */
export function isResponding(item: IncidentListItem, nowMs: number): boolean {
  if (isActiveStatus(item.status)) return false;
  const { view, contactViewUntil } = item.myPermissions;
  if (view !== "RESPONSE" || contactViewUntil === null) return false;
  const until = Date.parse(contactViewUntil);
  return !Number.isNaN(until) && nowMs < until;
}

/** 받은 줄을 세 묶음으로 나눕니다. 진행 중의 순서는 긴급 창의 `sortCards`를 그대로 씁니다. */
export function groupIncidents(items: readonly IncidentListItem[], nowMs: number): IncidentGroups {
  const unique = dedupeById(items);
  const byId = new Map(unique.map((item) => [item.id, item] as const));
  const active = sortCards(unique.filter((item) => isActiveStatus(item.status)).map((item) => ({ incidentId: item.id, detail: item })))
    .map((card) => byId.get(card.incidentId)!);
  const responding = unique.filter((item) => isResponding(item, nowMs));
  const pinned = new Set([...active, ...responding].map((item) => item.id));
  const past = unique
    .filter((item) => !pinned.has(item.id))
    .sort((a, b) => detectedMs(b) - detectedMs(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { active, responding, past };
}

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  NOTIFYING_1ST: "1차 알림 중",
  NOTIFYING_2ND: "2차 알림 중",
  RECOVERY_PENDING: "회복 확인 대기",
  ESCALATED_119: CALL119_ACCEPTED_LABEL,
  RESOLVED: "조치 완료",
  DISMISSED: "오탐 종료",
};

export const OUTCOME_LABEL: Record<IncidentOutcome, string> = {
  REAL_FALL: "실제 낙상",
  FALSE_ALARM: "오탐",
  OTHER: "기타",
};

/**
 * 줄의 119 배지. 119(모의) 접수 기록이 있으면(자동·수동) 상태가 `RESOLVED` 등으로 바뀌어도 배지를 두고, 없으면 `null`(#374).
 * 글자는 `ST-020` 단계 배지와 같은 함수(`call119Badge`)로 고릅니다: 접수 확인이면 "119 신고됨", 아니면 "119 접수 확인 필요"(부록 B 278번).
 */
export function emergencyCallBadge(item: Pick<IncidentListItem, "emergencyCall">): string | null {
  return call119Badge(item.emergencyCall);
}

/**
 * 줄의 "상태" 칸 글자. 상태 글자는 이 함수 하나로 정합니다(`IncidentRow`가 `STATUS_LABEL`을 직접 쓰지 않음).
 * `ESCALATED_119`이면 줄 배지와 같은 함수(`call119Badge`)의 글자를 써서, 배지와 상태 글자가 서로 다른 119 문구를 보이지 않게 합니다:
 * 접수 확인이면 "119 신고됨", 아니면 "119 접수 확인 필요"이고, 접수 기록이 없으면 사건 화면과 같은 `call119LabelWithoutRecord`의 글자
 * (도움 요청의 취소 유예 등 다음 동작이 `HELP_GRACE`면 "119 신고 대기", 그 밖은 "119 신고됨")입니다(부록 B 280번, #392, #170).
 * 새 사건으로 이어져 끝난 사건(`closeMethod`가 `NEW_INCIDENT`)은 위보다 먼저 "새 사건으로 이어짐"(`ST-031`의 종료 수단 글자와 같음)을 씁니다(#401, 부록 B 357번 `[제안]`).
 * 그 밖의 상태는 `STATUS_LABEL` 그대로입니다.
 */
export function statusText(item: Pick<IncidentListItem, "status" | "emergencyCall" | "chain" | "closeMethod">): string {
  if (item.closeMethod === "NEW_INCIDENT") return CLOSE_METHOD_LABEL.NEW_INCIDENT;
  if (item.status === "ESCALATED_119") return call119Badge(item.emergencyCall) ?? call119LabelWithoutRecord(item.chain);
  return STATUS_LABEL[item.status];
}

/** 줄의 "조치" 칸. 조치 전이면 "조치 전". 새 사건으로 이어져 끝난 사건은 조치한 것이 아니라서 `null`(칸을 그리지 않음, #401). */
export function actionText(item: Pick<IncidentListItem, "action" | "closeMethod">): string | null {
  if (item.closeMethod === "NEW_INCIDENT") return null;
  return item.action ? ACTION_LABEL[item.action.actionType] : "조치 전";
}

/** 줄의 "결과 분류" 칸. 끝난 사건만 보이고, 진행 중이면 `null`(아직 분류할 수 없음) */
export function outcomeText(item: Pick<IncidentListItem, "status" | "outcome">): string | null {
  if (isActiveStatus(item.status)) return null;
  return item.outcome ? OUTCOME_LABEL[item.outcome] : "분류 전";
}

/** 줄의 카메라 위치. 카메라가 여럿이면 쉼표로 이어 보입니다. 카메라가 없는 사건(도움 요청 등)은 빈 글자이고, 줄은 이 칸을 그리지 않습니다(#1052). */
export function cameraText(item: Pick<IncidentListItem, "cameras">): string {
  return item.cameras.map((camera) => camera.label).join(", ");
}

/** 지난 사건 한 날의 묶음. `label`은 오늘이면 "오늘", 아니면 "12월 13일"(해가 다르면 "2025년 12월 13일") */
export interface DayGroup {
  /** 한국 시간 날짜 `YYYY-MM-DD` */
  day: string;
  label: string;
  items: IncidentListItem[];
}

const KST_OFFSET_MS = 9 * 3600 * 1000;

function kstDay(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 지난 사건을 한국 시간 날짜별로 묶습니다(명세 05장 ST-030, 부록 B 322번). 받은 순서(감지 최신순)를 지키고, 날짜는 처음 나온 순서입니다.
 * 날짜를 읽을 수 없는 줄은 맨 끝 "날짜 없음" 묶음에 둡니다.
 */
export function groupByDay(items: readonly IncidentListItem[], nowMs: number): DayGroup[] {
  const today = kstDay(nowMs);
  const groups = new Map<string, DayGroup>();
  for (const item of items) {
    const ms = Date.parse(item.detectedAt);
    const day = Number.isNaN(ms) ? "" : kstDay(ms);
    let group = groups.get(day);
    if (!group) {
      const [y, m, d] = day.split("-");
      const label = day === "" ? "날짜 없음" : day === today ? "오늘" : `${y === today.slice(0, 4) ? "" : `${y}년 `}${Number(m)}월 ${Number(d)}일`;
      group = { day, label, items: [] };
      groups.set(day, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}
