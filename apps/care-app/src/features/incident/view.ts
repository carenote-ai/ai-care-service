// 사건 대응 화면(ST-020)과 사건 기록 화면(ST-031)이 서버 응답에서 화면 모양을 정하는 함수들(명세 05장, 06장 3-4).
// 권한과 열람 범위는 서버 응답(`view`, `canAct`, `contactViewUntil`)이 정하고, 이 파일은 그 값을 문구와 버튼 상태로 옮기기만 합니다.
// 앱의 시계(`nowMs`)는 화면 전환과 남은 시간 표시에만 씁니다.
import type { ActionType, CloseMethod, EscalationPhase, IncidentType } from "@ai-care/contracts";
import type { IncidentDetail } from "../../api/index.js";
import { formatRemaining } from "../emergency/order.js";

export type ScreenKind = "RESPONSE" | "RECORD";

/**
 * 어느 화면을 열지. 서버가 준 `view`를 따르고, 대응 중(`RESPONSE`)에 화면을 열어 둔 채 `contactViewUntil`이 지나면 `RECORD`로 바꿉니다.
 * 사건이 진행 중이면 `contactViewUntil`은 `null`이라 시각으로 바뀌지 않습니다(명세 06장 3-4).
 */
export function screenFor(detail: IncidentDetail, nowMs: number): ScreenKind {
  const { view, contactViewUntil } = detail.myPermissions;
  if (view === "RECORD") return "RECORD";
  if (contactViewUntil !== null) {
    const until = Date.parse(contactViewUntil);
    if (!Number.isNaN(until) && nowMs >= until) return "RECORD";
  }
  return "RESPONSE";
}

/**
 * 주소와 전화번호를 지운 사본. 열람 시간이 지나 화면을 `ST-031`로 바꿀 때, 이미 받아 둔 응답에서도 주소가 남지 않게 합니다.
 * 이어서 서버에서 다시 받으면 서버가 주소를 뺀 응답을 줍니다.
 */
export function stripContact(detail: IncidentDetail): IncidentDetail {
  const recipient = { ...detail.recipient };
  delete recipient.addressDetail;
  delete recipient.phone;
  delete recipient.addressError;
  return { ...detail, recipient };
}

export const TYPE_LABEL: Record<IncidentType, string> = {
  FALL: "낙상 의심",
  HELP_REQUEST: "도움 요청",
  LYING_LONG: "누움 확인",
};

/** 조치 종류를 "(현장 대응)"처럼 문장 끝에 붙이는 말 */
export const ACTION_LABEL: Record<ActionType, string> = {
  ON_SITE: "현장 대응",
  FALSE_ALARM: "오탐",
  CALL_119: "119 신고",
  ESCALATE_CHAIN: "낙상 체인으로 전환",
};

export const CLOSE_METHOD_LABEL: Record<CloseMethod, string> = {
  SCREEN_ONLY: "화면만 보고",
  PHONE: "전화",
  VISIT: "방문",
  SELF_CONFIRM: "본인 확인",
  CALL_119: "119 신고",
  NEW_INCIDENT: "새 사건으로 이어짐",
};

/** 성별 글자. 서버가 `F`/`M`을 주든 `여`/`남`을 주든 같은 "여성"·"남성"으로 보입니다(#1035). */
export function genderLabel(gender: string): string {
  return gender === "F" || gender === "여" ? "여성" : gender === "M" || gender === "남" ? "남성" : "";
}

/**
 * 119 배지 글자. 사건이 `RESOLVED` 등으로 끝난 뒤에도 서버는 접수 기록(`emergencyCall`)을 그대로 줍니다(#374). 사건 화면(`ST-020`)의 단계 배지와 사건 목록(`ST-030`)의 줄 배지가 함께 씁니다(명세 05장, 부록 B 278번).
 * 접수 기록이 있으면 접수가 확인됐을 때(`isAccepted`) "119 신고됨", 아니면(접수 중·접수 실패, 자동·수동 모두) "119 접수 확인 필요"이고, 기록이 없으면 `null`입니다.
 */
export function call119Badge(emergencyCall: { isAccepted: boolean } | null | undefined): string | null {
  if (emergencyCall === null || emergencyCall === undefined) return null;
  return emergencyCall.isAccepted ? CALL119_ACCEPTED_LABEL : CALL119_NOT_ACCEPTED_LABEL;
}

/**
 * "119 신고" 버튼을 뺄 만큼 119 신고가 끝났는가: 접수가 확인됐거나(`isAccepted`), 담당자의 수동 신고(`MANUAL`)인 경우입니다.
 * 수동 신고는 `CALL_119` 조치가 있어 접수가 실패해도 서버의 주기 재시도가 이어지고, 같은 조치를 다시 보내면 서버가 409로 받지 않습니다.
 * 접수되지 않은 자동 신고(접수 중·웹훅 실패)는 버튼을 남겨, 담당자의 "119 신고"로 서버가 접수를 다시 시도하게 합니다(`retryAcceptance`, #292).
 */
export function isCall119Settled(detail: Pick<IncidentDetail, "emergencyCall">): boolean {
  const call = detail.emergencyCall;
  return call !== null && call !== undefined && (call.isAccepted || call.trigger === "MANUAL");
}

/**
 * 접수 기록이 없는 `ESCALATED_119`의 119 글자. 다음 동작이 `HELP_GRACE`면 아직 119로 보내지 않은 것이라 "119 신고 대기"이고, 그 밖은 "119 신고됨"입니다.
 * `HELP_GRACE`는 도움 요청의 취소 유예(5초)와, 진행 중 사건에 합친 도움 요청·본인 확인 "도와주세요"가 접수되기 직전입니다(F-DET-05, F-INC-12, #170, 부록 B 278·280번 `[제안]`).
 * 목록 줄의 상태 글자(`statusText`)도 이 함수를 써서 두 화면이 같은 글자를 보입니다.
 */
export function call119LabelWithoutRecord(chain: { timer: EscalationPhase | null }): string {
  return chain.timer === "HELP_GRACE" ? CALL119_PENDING_LABEL : CALL119_ACCEPTED_LABEL;
}

/**
 * 단계 배지: 1차·2차·119 신고 대기·119 신고됨·119 접수 확인 필요. 119 접수 기록이 있으면 상태와 상관없이 `call119Badge`의 글자입니다(#374, 부록 B 278번).
 * 접수 기록이 없는 `ESCALATED_119`는 `call119LabelWithoutRecord`의 글자이고, 그 밖의 끝난 사건은 `null`(단계를 보이지 않음)
 */
export function stepLabel(detail: IncidentDetail): string | null {
  const call119 = call119Badge(detail.emergencyCall);
  if (call119 !== null) return call119;
  if (detail.status === "ESCALATED_119") return call119LabelWithoutRecord(detail.chain);
  if (detail.status === "NOTIFYING_1ST") return "1차";
  if (detail.status === "NOTIFYING_2ND") return "2차";
  if (detail.status === "RECOVERY_PENDING") return detail.chain.step === 2 ? "2차" : "1차";
  return null;
}

/** 119 배지 글자 가운데 접수가 확인됐을 때(또는 접수 기록이 없는 `ESCALATED_119`)의 글자. 목록 줄의 상태 글자도 이 상수를 씁니다(#392). */
export const CALL119_ACCEPTED_LABEL = "119 신고됨";

/** 접수 기록이 없는 `ESCALATED_119` 가운데 도움 요청의 취소 유예 등으로 아직 119로 보내지 않은 사건의 글자(#170). 색은 `ESCALATED_119`라 `danger`입니다. */
export const CALL119_PENDING_LABEL = "119 신고 대기";

/** 119 배지 글자 가운데 접수가 확인되지 않았을 때의 글자. 목록 배지처럼 두 화면 모두 `danger`로 보입니다. */
const CALL119_NOT_ACCEPTED_LABEL = "119 접수 확인 필요";

/**
 * 단계 배지의 색. `ESCALATED_119`와 "119 접수 확인 필요"는 `danger`(목록 줄 배지와 같은 색), 그 밖은 `information`입니다.
 * 끝난 사건의 "119 신고됨"은 지금처럼 `information`입니다.
 */
export function stepBadgeTone(detail: Pick<IncidentDetail, "status">, step: string): "danger" | "information" {
  return detail.status === "ESCALATED_119" || step === CALL119_NOT_ACCEPTED_LABEL ? "danger" : "information";
}

/** 카메라 이름들. 카메라가 여러 대일 때만 지금 좌표가 잡히는 카메라에 표시를 붙입니다. */
export function cameraLines(detail: IncidentDetail): Array<{ label: string; isTracking: boolean }> {
  const many = detail.cameras.length > 1;
  return detail.cameras.map((c) => ({ label: c.label, isTracking: many && c.isTracking === true }));
}

/** "3분 전" 같은 감지 뒤 지난 시간(표시용). 1분보다 짧으면 "방금 전" */
export function relativeAgo(isoTime: string, nowMs: number): string {
  const at = Date.parse(isoTime);
  if (Number.isNaN(at)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60000);
  if (minutes < 1) return "방금 전";
  if (minutes < 60) return `${minutes}분 전`;
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분 전`;
}

const FEATURE_LABELS: Record<string, { label: string; unit?: string }> = {
  hipDropSpeed: { label: "엉덩이 하강 속도", unit: "신체 길이/초" },
  torsoAngleChangeDeg: { label: "몸통 각도 변화", unit: "°" },
  torsoAngleChangeSec: { label: "몸통 각도 변화 시간", unit: "초" },
  boxRatioFlipped: { label: "사람 영역 가로 전환" },
  stillSec: { label: "누운 뒤 움직임이 적었던 시간", unit: "초" },
  isSleepHours: { label: "평소 취침 시간대" },
};

/**
 * 특징값 표의 한 줄(명세 06장 8-3). 이름을 모르는 키는 키 그대로 보입니다(숫자·예/아니오뿐인 값).
 * `value`는 붙여 쓴 글자, `amount`·`unit`은 화면에서 단위를 작게 쓰려고 나눈 값입니다(°는 숫자에 붙여 `amount`에 둡니다).
 */
export function featureRows(
  features: Record<string, number | boolean>,
): Array<{ key: string; label: string; value: string; amount: string; unit?: string }> {
  return Object.entries(features).map(([key, raw]) => {
    const meta = FEATURE_LABELS[key];
    const label = meta?.label ?? key;
    if (typeof raw === "boolean") {
      const text = raw ? "예" : "아니오";
      return { key, label, value: text, amount: text };
    }
    const unit = meta?.unit;
    if (unit === "°") return { key, label, value: `${raw}°`, amount: `${raw}°` };
    return unit ? { key, label, value: `${raw} ${unit}`, amount: String(raw), unit } : { key, label, value: String(raw), amount: String(raw) };
  });
}

export type ActionButtonKey = "ON_SITE" | "FALSE_ALARM" | "CALL_119" | "CLOSE_RECOVERY" | "ESCALATE_CHAIN" | "FINISH_HELP";

export interface ActionButton {
  key: ActionButtonKey;
  label: string;
  /** 막힌 버튼은 자리만 남습니다(다른 담당자가 조치한 뒤) */
  disabled: boolean;
}

export interface ActionPanel {
  /** 참이면 조치 버튼 대신 "1·2차 담당자가 아니어서 조치할 수 없습니다"와 1·2차 이름을 보입니다. */
  viewOnly: boolean;
  buttons: ActionButton[];
  /** 누가 언제 조치했는지 한 줄(조치가 있을 때) */
  actedText: string | null;
  /** 오탐으로 끝난 지 시간이 지나 "119 신고"까지 막혔을 때 그 까닭을 알리는 문구 */
  blockedText: string | null;
}

const CALL119_LAPSED_TEXT = "오탐으로 끝난 뒤 시간이 지나 119 신고를 누를 수 없습니다";

/** 결과 분류 세 값의 화면 글자(명세 03 F-INC-04) */
export const OUTCOME_OPTIONS = [
  { value: "REAL_FALL", label: "실제 낙상" },
  { value: "FALSE_ALARM", label: "오탐" },
  { value: "OTHER", label: "기타" },
] as const;

/** 오탐 사유 네 값의 화면 글자(명세 03 F-INC-04 1번) */
export const FALSE_ALARM_REASON_OPTIONS = [
  { value: "SIT_OR_LIE", label: "앉기·눕기 동작" },
  { value: "PICK_UP", label: "물건 줍기" },
  { value: "CAMERA_BLOCKED", label: "카메라 가림" },
  { value: "OTHER", label: "기타" },
] as const;

/** 조치가 오탐이면 결과 분류는 오탐으로 잠기고 사유만 고칠 수 있습니다(F-INC-04 5번). */
export function isOutcomeLocked(detail: IncidentDetail): boolean {
  return detail.action?.actionType === "FALSE_ALARM";
}

/** 오탐 뒤 "119 신고"를 누를 수 있는 마지막 시각을 알리는 한 줄("14:44까지 119 신고를 누를 수 있습니다"). 누를 수 없으면 `null` */
export function call119UntilText(detail: IncidentDetail, formatTime: (iso: string) => string): string | null {
  if (detail.action?.actionType !== "FALSE_ALARM" || !detail.myPermissions.call119Until) return null;
  return `${formatTime(detail.myPermissions.call119Until)}까지 119 신고를 누를 수 있습니다`;
}

/**
 * 누움 확인 방식(`CONFIRM_ONLY`)으로 진행 중인 누움 사건인지(명세 05장 ST-020 "누움 확인 형태"). 낙상 체인으로 전환하거나 끝나면 거짓입니다.
 * 이 형태는 남은 시간 막대와 119 신고 버튼이 없고, 버튼 3개와 "○○에서 n분째 누워 계십니다" 문장을 둡니다.
 */
export function isLyingCheck(detail: Pick<IncidentDetail, "type" | "escalationMode" | "status">): boolean {
  return detail.type === "LYING_LONG" && detail.escalationMode === "CONFIRM_ONLY" && (detail.status === "NOTIFYING_1ST" || detail.status === "NOTIFYING_2ND");
}

/** "거실에서 12분째 누워 계십니다". 장소나 시작 시각을 모르면 `null`. 분은 1분 아래면 1로 보입니다. */
export function lyingLine(detail: Pick<IncidentDetail, "lying" | "cameras">, nowMs: number): string | null {
  const since = detail.lying ? Date.parse(detail.lying.since) : NaN;
  const place = detail.cameras[0]?.label;
  if (Number.isNaN(since) || !place) return null;
  return `${place}에서 ${Math.max(1, Math.round((nowMs - since) / 60_000))}분째 누워 계십니다`;
}

/**
 * 도움 요청 형태(명세 05장 ST-020 "도움 요청 형태", F-DET-05 3번)의 문장. 점수와 남은 시간 막대 대신 크게 보입니다.
 * 접수 상태는 단계 배지(119 신고 대기·119 신고됨·119 접수 확인 필요)와 119 띠가 보입니다.
 */
export const HELP_REQUEST_LINE = "도움 요청 버튼을 눌렀습니다. 119에 신고합니다";

const LABEL = {
  onSite: "직접 대응",
  falseAlarm: "오탐",
  call119: "119 신고",
  closeRecovery: "확인하고 끝내기",
  finishHelp: "끝내기",
  lyingNormal: "정상(낮잠 등)",
  lyingVisit: "방문 필요",
  lyingEscalate: "낙상 체인으로 전환",
} as const;

/** "○○님이 14:34에 조치했습니다(현장 대응)". 조치자 이름을 모르면 "다른 담당자" */
export function actedText(detail: IncidentDetail, formatTime: (iso: string) => string): string | null {
  const { action } = detail;
  if (!action) return null;
  const who = action.actedByName ?? "다른 담당자";
  return `${who}님이 ${formatTime(action.actedAt)}에 조치했습니다(${ACTION_LABEL[action.actionType]})`;
}

/**
 * 오탐으로 끝난 사건에서 "119 신고"를 누를 수 있는 시간이 지났는지(`incident.reopen_window_min`).
 * 시각은 서버가 응답의 `myPermissions.call119Until`로 줍니다(화면에 10분을 쓰지 않습니다). 값이 없으면 막지 않고 서버의 409에 맡깁니다.
 * 앱의 시계는 버튼을 막는 데만 쓰고, 저장할 수 있는지는 서버가 정합니다.
 */
export function call119Lapsed(detail: IncidentDetail, nowMs: number | undefined): boolean {
  if (nowMs === undefined || detail.action?.actionType !== "FALSE_ALARM") return false;
  const until = detail.myPermissions.call119Until ? Date.parse(detail.myPermissions.call119Until) : NaN;
  return !Number.isNaN(until) && nowMs >= until;
}

/**
 * "오탐 취소"(F-INC-09) 버튼을 보일지. 서버가 `myPermissions.reopenUntil`을 준 동안만 보이고(오탐을 누른 본인을 포함한 1·2차),
 * 앱의 시계로 그 시각이 지나면 숨깁니다(완료 조건 "10분이 지나면 버튼이 보이지 않는다"). 다시 열 수 있는지는 서버가 정합니다(지나면 409).
 * 옛 서버처럼 키가 없으면 보이지 않습니다.
 */
export function canReopen(detail: IncidentDetail, nowMs: number | undefined): boolean {
  const until = detail.myPermissions.reopenUntil ? Date.parse(detail.myPermissions.reopenUntil) : NaN;
  if (Number.isNaN(until) || detail.status !== "DISMISSED") return false;
  return nowMs === undefined || nowMs < until;
}

/** 사건 기록(`ST-031`)의 조치 자리. 버튼이 없으면 `buttons`가 비어 있습니다. */
export interface RecordActionPanel {
  buttons: ActionButton[];
  blockedText: string | null;
}

/**
 * 사건 기록(`ST-031`)에 둘 조치 버튼. 다른 담당자가 오탐으로 끝낸 사건에서, 서버가 `canAct`와 `call119Until`을 준 동안만
 * "119 신고" 하나를 둡니다(서버 #130은 이 사건을 `view: RECORD`로 줍니다. 명세 03 F-INC-02 "오탐으로 끝난 사건은 바로 `ST-031`",
 * 01장 상태 전이 `DISMISSED` → `RESOLVED`). 오탐을 누른 본인, 시간이 지난 사건, 그 밖의 끝난 사건은 버튼이 없습니다.
 * 앱의 시계로 시간이 지난 것을 알면 버튼을 막고 까닭을 보이며, 저장할 수 있는지는 서버가 정합니다(지나면 409).
 */
export function recordActionPanel(detail: IncidentDetail, nowMs?: number): RecordActionPanel {
  const none: RecordActionPanel = { buttons: [], blockedText: null };
  if (isCall119Settled(detail)) return none;
  if (!detail.myPermissions.canAct || detail.action?.actionType !== "FALSE_ALARM" || !detail.myPermissions.call119Until) return none;
  const lapsed = call119Lapsed(detail, nowMs);
  return {
    buttons: [{ key: "CALL_119", label: LABEL.call119, disabled: lapsed }],
    blockedText: lapsed ? CALL119_LAPSED_TEXT : null,
  };
}

/**
 * 조치 버튼 자리(명세 05장 ST-020 상태별 변화). 버튼을 눌렀을 때의 동작과 확인 창은 `useActionFlow`(#132)가 붙입니다.
 * - `canAct`가 거짓: 버튼 없음
 * - 도움 요청 사건: 119 접수가 끝난 뒤(`ESCALATED_119`, 취소 유예 `HELP_GRACE` 아님)에 조치가 없으면 "끝내기" 하나만, 그 밖은 버튼 없음(#1033, #1094)
 * - 조치가 있음(다른 담당자가 조치함, 대응 중): 셋 가운데 "119 신고"만 켜짐
 * - 회복 확인 대기: "확인하고 끝내기"와 "119 신고"
 * - 119로 넘어감: "직접 대응"과 "오탐" 둘
 * - 그 밖의 진행 중: 셋
 * - 119 신고가 끝났으면(접수 확인 또는 수동 신고, `isCall119Settled`) 어느 경우든 "119 신고"를 두지 않습니다(#374). 조치가 있으면 버튼이 남지 않습니다.
 *   접수되지 않은 자동 신고는 "119 신고"를 그대로 둡니다(다시 접수할 길).
 */
export function actionPanel(detail: IncidentDetail, formatTime: (iso: string) => string, nowMs?: number): ActionPanel {
  const acted = actedText(detail, formatTime);
  if (!detail.myPermissions.canAct) return { viewOnly: true, buttons: [], actedText: acted, blockedText: null };
  // 도움 요청 형태는 119를 보내기 전에 조치를 묻지 않습니다(명세 05장 ST-020, F-DET-05 3번). 119는 서버가 바로 보내므로 "119 신고"도 두지 않습니다(#1033).
  // 119로 넘어간 뒤에는 사건을 끝낼 길로 "끝내기" 하나만 둡니다(#1094). 취소 유예 5초 동안과 조치가 있는 뒤에는 없습니다.
  if (detail.type === "HELP_REQUEST") {
    const canFinish = detail.status === "ESCALATED_119" && detail.chain.timer !== "HELP_GRACE" && !detail.action;
    return { viewOnly: false, buttons: canFinish ? [{ key: "FINISH_HELP", label: LABEL.finishHelp, disabled: false }] : [], actedText: acted, blockedText: null };
  }
  if (detail.action) {
    if (isCall119Settled(detail)) return { viewOnly: false, actedText: acted, blockedText: null, buttons: [] };
    const lapsed = call119Lapsed(detail, nowMs);
    return {
      viewOnly: false,
      actedText: acted,
      blockedText: lapsed ? CALL119_LAPSED_TEXT : null,
      buttons: [
        { key: "ON_SITE", label: LABEL.onSite, disabled: true },
        { key: "FALSE_ALARM", label: LABEL.falseAlarm, disabled: true },
        { key: "CALL_119", label: LABEL.call119, disabled: lapsed },
      ],
    };
  }
  if (isLyingCheck(detail)) {
    // 누움 확인 형태(F-INC-08): 119 신고 버튼이 없습니다. 정상은 오탐, 방문 필요는 현장 대응으로 저장됩니다.
    return {
      viewOnly: false,
      actedText: null,
      blockedText: null,
      buttons: [
        { key: "FALSE_ALARM", label: LABEL.lyingNormal, disabled: false },
        { key: "ON_SITE", label: LABEL.lyingVisit, disabled: false },
        { key: "ESCALATE_CHAIN", label: LABEL.lyingEscalate, disabled: false },
      ],
    };
  }
  if (detail.status === "RECOVERY_PENDING") {
    return {
      viewOnly: false,
      actedText: null,
      blockedText: null,
      buttons: [
        { key: "CLOSE_RECOVERY", label: LABEL.closeRecovery, disabled: false },
        ...(isCall119Settled(detail) ? [] : [{ key: "CALL_119" as const, label: LABEL.call119, disabled: false }]),
      ],
    };
  }
  if (detail.status === "ESCALATED_119") {
    return {
      viewOnly: false,
      actedText: null,
      blockedText: null,
      buttons: [
        { key: "ON_SITE", label: LABEL.onSite, disabled: false },
        { key: "FALSE_ALARM", label: LABEL.falseAlarm, disabled: false },
      ],
    };
  }
  return {
    viewOnly: false,
    actedText: null,
    blockedText: null,
    buttons: [
      { key: "ON_SITE", label: LABEL.onSite, disabled: false },
      { key: "FALSE_ALARM", label: LABEL.falseAlarm, disabled: false },
      ...(isCall119Settled(detail) ? [] : [{ key: "CALL_119" as const, label: LABEL.call119, disabled: false }]),
    ],
  };
}

export interface Band {
  id: "UNOBSERVED" | "RECOVERY" | "CALL_ACCEPTED" | "CALL_NOT_ACCEPTED" | "LATE_RECORD" | "RESUMED" | "REALTIME_DOWN";
  tone: "danger" | "warning" | "success" | "info";
  /** 톤의 기본 아이콘 대신 쓸 아이콘. 빨간 띠인데 실패가 아닌 안내일 때 */
  icon?: "information-fill";
  text: string;
  /** 참이면 119 전화 버튼을 함께 보입니다. */
  call?: boolean;
  /** 참이면 "상태 확인됨" 버튼을 함께 보입니다(조치할 수 있는 담당자에게만). */
  confirmState?: boolean;
}

/** "상태를 볼 수 없음" 띠의 글자(명세 05장 ST-020 상태별 변화, F-ESC-10). */
export const UNOBSERVED_BAND_TEXT = "카메라에 모습이 잡히지 않습니다. 1분 안에 조치가 없으면 119에 신고합니다";

/** 담당자의 "상태 확인됨"으로 회복 확인 대기가 된 사건(F-ESC-10). 값이 없으면(옛 서버) 움직임 회복 문구를 씁니다. */
export function isStaffConfirmed(detail: Pick<IncidentDetail, "status" | "recovery">): boolean {
  return detail.status === "RECOVERY_PENDING" && detail.recovery?.by === "STAFF_CONFIRMED";
}

/** 움직임을 보지 못하고 사람이 확인한 것이라 "움직임이 다시 확인되었습니다"를 쓰지 않습니다(부록 B 378번). */
export function staffConfirmedText(time: string): string {
  return `담당자가 상태를 확인했습니다(${time}). 119 자동 신고를 멈췄습니다`;
}

/**
 * 체인 상태 띠(명세 05장 ST-020 상태별 변화, 03 F-INC-02 8번). "상태를 볼 수 없음" 띠와 "상태 확인됨" 버튼은 F-ESC-10입니다(#1070).
 * "실시간 연결 끊김. 감지 폰 보고: …" 띠(F-ESC-11, #177)는 체인이 진행 중이고 서버가 실시간 좌표가 끊겼다고(`observation.isRealtimeOk`) 하면서 감지 폰의 자세 요약이 있을 때 보입니다.
 * 명세는 회색 띠인데 `Alert`에 회색 톤이 없어 중립인 `info` 톤을 씁니다(PR 본문).
 * "119에 자동 신고했습니다(모의)"는 자동 신고(`trigger`가 `MANUAL`이 아님)의 접수가 확인된(`emergencyCall.isAccepted`) 뒤에만 보이고,
 * 조치로 사건이 끝난 뒤에도 남습니다(#374). 수동 119는 띠 없이 조치 문구 "(119 신고)"로 보입니다.
 * "119 신고가 접수되지 않았습니다…" 띠는 접수 기록이 있는데 접수가 확인되지 않았으면 상태와 상관없이 보입니다(끝난 사건에 "119 신고" 버튼이 남는 까닭, 부록 B 278번).
 * 접수 기록이 없는 `ESCALATED_119`에도 지금처럼 보입니다.
 */
const POSTURE_SUMMARY_TEXT = { LYING: "누워 있음", SIT_OR_STAND: "앉거나 서 있음", NOT_VISIBLE: "사람이 보이지 않음" } as const;

export function statusBands(detail: IncidentDetail, formatTime: (iso: string) => string): Band[] {
  const bands: Band[] = [];
  // 상태를 볼 수 없음: 체인의 다음 동작이 `UNOBSERVED`인 동안. "상태 확인됨"은 조치할 수 있는 담당자(`canAct`)에게만 둡니다(#1070).
  if (detail.chain.timer === "UNOBSERVED" && detail.status !== "RECOVERY_PENDING") {
    bands.push({ id: "UNOBSERVED", tone: "danger", text: UNOBSERVED_BAND_TEXT, confirmState: detail.myPermissions.canAct });
  }
  if (detail.status === "RECOVERY_PENDING") {
    const text = isStaffConfirmed(detail) && detail.recovery ? staffConfirmedText(formatTime(detail.recovery.at)) : "움직임이 다시 확인되었습니다";
    bands.push({ id: "RECOVERY", tone: "success", text });
  }
  const call = detail.emergencyCall;
  const autoAccepted = call?.isAccepted === true && call.trigger !== "MANUAL";
  if (autoAccepted) {
    // 명세는 빨간 띠라 색은 그대로 두고, 접수 성공 안내라 실패(X) 아이콘 대신 안내 아이콘을 씁니다(#1098).
    bands.push({ id: "CALL_ACCEPTED", tone: "danger", icon: "information-fill", text: "119에 자동 신고했습니다(모의)" });
  } else if (call ? !call.isAccepted : detail.status === "ESCALATED_119" && detail.chain.timer !== "HELP_GRACE") {
    // 도움 요청의 취소 유예 5초(`HELP_GRACE`) 동안은 아직 119로 보내지 않았으므로 "접수되지 않았습니다"를 보이지 않습니다.
    // 이때의 접수 상태는 단계 배지 "119 신고 대기"가 보입니다(#1033).
    bands.push({ id: "CALL_NOT_ACCEPTED", tone: "danger", text: "119 신고가 접수되지 않았습니다. 직접 119에 전화해 주세요", call: true });
  }
  if (detail.lateBySec !== null) {
    // 서버는 사건 시각(`detectedAt`)에 기록을 받은 시각을 넣으므로 그 시각이 알림 시각이고, 감지 시각은 늦은 만큼 뺀 값입니다
    // (서버의 늦은 기록 알림 문구와 같은 계산, `device-events.service.ts`).
    const receivedMs = Date.parse(detail.detectedAt);
    const sensedAt = Number.isNaN(receivedMs) ? null : new Date(receivedMs - detail.lateBySec * 1000).toISOString();
    bands.push({
      id: "LATE_RECORD",
      tone: "warning",
      text: `늦게 도착한 기록입니다.${sensedAt ? ` 감지 ${formatTime(sensedAt)} · 알림 ${formatTime(detail.detectedAt)}` : ""}`,
    });
  }
  if (detail.resumedAt !== null) {
    bands.push({ id: "RESUMED", tone: "warning", text: "시스템 장애로 늦게 알린 사건입니다" });
  }
  const { observation } = detail.chain;
  if ((detail.status === "NOTIFYING_1ST" || detail.status === "NOTIFYING_2ND") && !observation.isRealtimeOk && observation.postureSummary !== null) {
    bands.push({ id: "REALTIME_DOWN", tone: "info", text: `실시간 연결 끊김. 감지 폰 보고: ${POSTURE_SUMMARY_TEXT[observation.postureSummary]}` });
  }
  return bands;
}

export interface TimerInfo {
  dueMs: number;
  /** "조치까지 0:42"처럼 앞부분과 남은 시간을 이은 글자 */
  label: string;
  /** 남은 시간 앞부분: "조치까지"(상태를 볼 수 없음이면 "119까지") */
  prefix: string;
  /** 남은 시간 `m:ss` */
  left: string;
  /** 시간이 지나면 일어날 일 한 줄. 알 수 없으면(체인 단계가 아직 없음) 없습니다. */
  after?: string;
  hint?: string;
}

/**
 * 시간이 지나면 일어날 일 한 줄(명세 05장 ST-010·ST-020, 부록 B 322번).
 * 1차 단계는 "지나면 2차 담당자에게 알립니다", 2차 단계와 상태를 볼 수 없음("119까지")은 "지나면 119에 신고합니다"(`[제안]`).
 * 체인 단계를 모르면(단계가 아직 없는 새 사건) 쓰지 않습니다.
 */
export function afterText(chain: Pick<IncidentDetail["chain"], "step" | "timer">): string | undefined {
  if (chain.timer === "UNOBSERVED" || chain.step === 2) return "지나면 119에 신고합니다";
  if (chain.step === 1) return "지나면 2차 담당자에게 알립니다";
  return undefined;
}

/**
 * 2차 단계 재확인 중인가(타이머 단계 `RECHECK`). 결과가 "판정 불가"면 서버가 재확인을 다시 시작하며 마감을 새로 잡으므로,
 * 이 마감은 담당자가 조치할 기한으로 보이지 않습니다(명세 05장 ST-020, #1160). 사건 화면·긴급 창·홈 카드·사건 목록이 같이 씁니다.
 */
export function isRechecking(chain: Pick<IncidentDetail["chain"], "timer"> | null | undefined): boolean {
  return chain?.timer === "RECHECK";
}

export const RECHECK_TEXT = "상태를 다시 확인하고 있습니다";
export const RECHECK_HINT = "곧 결과에 따라 119 신고 여부가 정해집니다";

/** 남은 시간(요소 2). 회복 확인 대기·재확인 중·끝난 사건에는 없습니다. */
export function timerInfo(detail: IncidentDetail, nowMs: number): TimerInfo | null {
  if (detail.status !== "NOTIFYING_1ST" && detail.status !== "NOTIFYING_2ND") return null;
  // 누움 확인 형태에는 남은 시간 막대를 두지 않습니다(명세 05장 ST-020).
  if (isLyingCheck(detail) || isRechecking(detail.chain)) return null;
  const { dueAt, timer, step } = detail.chain;
  const dueMs = dueAt ? Date.parse(dueAt) : NaN;
  if (Number.isNaN(dueMs)) return null;
  const left = formatRemaining(dueMs, nowMs);
  const prefix = timer === "UNOBSERVED" ? "119까지" : "조치까지";
  return {
    dueMs,
    label: `${prefix} ${left}`,
    prefix,
    left,
    after: afterText(detail.chain),
    hint: step === 2 ? "2차 담당자에게도 알렸습니다" : undefined,
  };
}

/** 대응 중 "주소 보기 42분 남음". 분은 올림이고, 마지막 시각이 지났거나 없으면 `null` */
export function contactViewRemaining(detail: IncidentDetail, nowMs: number): string | null {
  const { contactViewUntil } = detail.myPermissions;
  if (contactViewUntil === null) return null;
  const until = Date.parse(contactViewUntil);
  if (Number.isNaN(until) || until <= nowMs) return null;
  return `주소 보기 ${Math.ceil((until - nowMs) / 60000)}분 남음`;
}

/** `ST-031` 결과 배지 글자: 현장 대응·오탐·119 신고. 조치 없이 끝났으면 "종료" */
export function resultLabel(detail: Pick<IncidentDetail, "action">): string {
  return detail.action ? ACTION_LABEL[detail.action.actionType] : "종료";
}
