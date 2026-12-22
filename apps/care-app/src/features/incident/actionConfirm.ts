// 조치 확인 창(`ST-021`)이 서버에 보낼 값을 정하는 함수들(명세 03 F-INC-03, 05장 ST-021·11, 06장 3-2).
// 화면 상태와 네트워크는 `useActionFlow.ts`가 맡고, 여기는 값만 다룹니다.
import type { ActionRequest, ChosenCloseMethod } from "../../api/index.js";
import { ACTION_MEMO_MAX_LENGTH } from "../../api/index.js";
import type { ActionButtonKey } from "./view.js";

/** 종료 수단 선택지(명세 05장 ST-021: "화면만 보고"·"전화"·"방문") */
export const CLOSE_METHOD_CHOICES: ReadonlyArray<{ value: ChosenCloseMethod; label: string }> = [
  { value: "SCREEN_ONLY", label: "화면만 보고" },
  { value: "PHONE", label: "전화" },
  { value: "VISIT", label: "방문" },
];

/** 고른 조치를 큰 글씨로 다시 보여 주는 문장 */
export const CONFIRM_HEADLINE: Record<ActionButtonKey, string> = {
  ON_SITE: "직접 대응합니다",
  FALSE_ALARM: "오탐으로 끝냅니다",
  CALL_119: "119에 신고합니다(모의)",
  CLOSE_RECOVERY: "확인하고 끝냅니다",
  FINISH_HELP: "도움 요청 사건을 끝냅니다",
  ESCALATE_CHAIN: "낙상 체인으로 전환합니다",
};

/**
 * 고른 조치 아래에 풀어 쓰는 문장. "직접 대응"은 버튼 이름에서 "출동"이 빠져 여기서 설명합니다(명세 05장 ST-021, 부록 B 322번).
 * 값이 없는 조치는 문장을 두지 않습니다.
 */
export const CONFIRM_DETAIL: Partial<Record<ActionButtonKey, string>> = {
  ON_SITE: "현장에 가거나 직접 처리합니다. 30분 뒤 도착 여부를 묻습니다.",
  ESCALATE_CHAIN: "사건을 끝내지 않고 낙상과 같은 절차로 넘깁니다. 조치 제한시간이 새로 시작됩니다.",
};

/**
 * 누움 확인 형태의 두 버튼은 확인 창(`ST-021`)을 거치지 않고, 앱이 종료 수단을 채워 바로 보냅니다(F-INC-08, G-70).
 * "정상(낮잠 등)"은 화면만 보고(`SCREEN_ONLY`), "방문 필요"는 방문(`VISIT`)입니다. "낙상 체인으로 전환"은 확인 창을 거칩니다.
 */
export const LYING_DIRECT_CLOSE: Partial<Record<ActionButtonKey, ChosenCloseMethod>> = {
  FALSE_ALARM: "SCREEN_ONLY",
  ON_SITE: "VISIT",
};

/** 오탐·현장 대응·확인하고 끝내기·도움 요청 끝내기는 종료 수단을 골라야 하고, 119 신고와 낙상 체인 전환은 수단을 묻지 않습니다(사건을 끝내지 않거나 서버가 `CALL_119`로 정함). */
export function needsCloseMethod(key: ActionButtonKey): boolean {
  return key !== "CALL_119" && key !== "ESCALATE_CHAIN";
}

/** "확인"을 누를 수 있는지 */
export function canConfirm(key: ActionButtonKey, closeMethod: ChosenCloseMethod | null): boolean {
  return !needsCloseMethod(key) || closeMethod !== null;
}

/**
 * 버튼이 서버에 보내는 조치 종류. "확인하고 끝내기"와 도움 요청의 "끝내기"는 고른 종료 수단이 `VISIT`이면 `ON_SITE`,
 * `PHONE`·`SCREEN_ONLY`이면 `FALSE_ALARM`입니다(G-62, 풀스택 결정 2026-12-05).
 */
export function actionTypeFor(key: ActionButtonKey, closeMethod: ChosenCloseMethod | null): ActionRequest["actionType"] {
  if (key === "CLOSE_RECOVERY" || key === "FINISH_HELP") return closeMethod === "VISIT" ? "ON_SITE" : "FALSE_ALARM";
  return key;
}

export interface ConfirmDraft {
  key: ActionButtonKey;
  /** 확인 창을 열 때 한 번 만들고, 다시 보낼 때도 같은 값 */
  requestId: string;
  closeMethod: ChosenCloseMethod | null;
  memo: string;
}

/** 보낼 요청. 종료 수단은 119 신고에는 싣지 않고, 메모는 앞뒤 공백을 떼어 비면 싣지 않습니다. */
export function buildActionRequest(draft: ConfirmDraft): ActionRequest {
  const memo = draft.memo.trim().slice(0, ACTION_MEMO_MAX_LENGTH);
  return {
    clientRequestId: draft.requestId,
    actionType: actionTypeFor(draft.key, draft.closeMethod),
    ...(needsCloseMethod(draft.key) && draft.closeMethod ? { closeMethod: draft.closeMethod } : {}),
    ...(memo !== "" ? { memo } : {}),
  };
}

/** 요청 ID(UUID v4). 브라우저와 WebView에 `crypto.randomUUID`가 없으면 `getRandomValues`로 만듭니다. */
export function newRequestId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
