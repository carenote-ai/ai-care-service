import { MessageType, Step, Uuid } from "@ai-care/contracts";
import { z } from "zod";

// 운영·장애 알림(F-NTF-05)의 종류와 내용 형식. 알림 내용은 대상 번호, 메시지 종류, 단계, 사유뿐입니다.
// 이름·주소·전화번호는 값이 들어갈 자리가 없도록, 모든 값을 UUID나 대문자 코드로만 받습니다.

/** 대상 번호가 가리키는 것. 사건 알림은 사건 ID, 그 밖은 그 번호만 싣습니다. */
export type OpsAlertSubject = "INCIDENT" | "DEVICE" | "RECIPIENT" | "ACCOUNT" | "REPORT" | "NONE";

/**
 * 알림의 급한 정도. 제목 앞 표시로만 씁니다.
 * - `URGENT`: 사건 진행(119·체인)이나 기록에 바로 영향이 있어 지금 봐야 함
 * - `CHECK`: 기기·계정·처리 이상이라 오늘 안에 확인할 것
 * - `INFO`: 동작은 이어지고 기록으로 남기는 것
 */
export type OpsAlertLevel = "URGENT" | "CHECK" | "INFO";

export interface OpsAlertCatalogEntry {
  /** 알림 제목(첫 줄)에 보이는 이름 */
  readonly label: string;
  readonly level: OpsAlertLevel;
  /** 무슨 일인지 한두 문장. 값 없이 고정 문구만 둡니다. */
  readonly summary: string;
  /** 받은 사람이 먼저 볼 곳 */
  readonly check: string;
  readonly subject: OpsAlertSubject;
  /** 알림에 적는 대상 줄 이름. 대상이 없으면 null */
  readonly subjectLabel: string | null;
  /** 대상 번호가 꼭 있어야 하는지. DLQ 메시지는 사건에 묶이지 않은 것(보고서 큐)도 있어 없어도 됩니다. */
  readonly idRequired: boolean;
}

type EntryText = Pick<OpsAlertCatalogEntry, "label" | "level" | "summary" | "check">;

const incident = (text: EntryText, idRequired = true): OpsAlertCatalogEntry => ({ ...text, subject: "INCIDENT", subjectLabel: "사건 ID", idRequired });
const subjectOf = (text: EntryText, subject: Exclude<OpsAlertSubject, "INCIDENT" | "NONE">, subjectLabel: string): OpsAlertCatalogEntry => ({
  ...text,
  subject,
  subjectLabel,
  idRequired: true,
});
const noSubject = (text: EntryText): OpsAlertCatalogEntry => ({ ...text, subject: "NONE", subjectLabel: null, idRequired: false });

const CHECK_INCIDENT = "관리자 웹 사건 상세의 이력(타임라인)과 worker 로그(사건 ID로 검색)";
const CHECK_DEVICE = "관리자 웹 기기 상세(상태·앱 버전·마지막 연결)와 감사 로그(기기 번호로 검색)";

/** 명세 03 F-NTF-05가 알리라고 한 것들. 부르는 쪽은 각 기능 이슈가 맡습니다. */
export const OPS_ALERT_CATALOG = {
  PUSH_SEND_FAILED: incident({
    label: "담당자 푸시 발송 실패",
    level: "URGENT",
    summary: "담당자에게 보내는 긴급 푸시가 실패했습니다. 담당자가 알림을 못 받았을 수 있습니다.",
    check: `${CHECK_INCIDENT}, FCM 상태`,
  }),
  DLQ_MESSAGE_HANDLED: incident(
    {
      label: "처리 못 한 큐 메시지(DLQ) 정리",
      level: "CHECK",
      summary: "여러 번 다시 시도해도 처리되지 않아 DLQ로 간 메시지를 DLQ 처리기가 정리했습니다. 사유가 처리 결과입니다.",
      check: "사유가 '처리하지 못해 남김'이면 worker·DLQ 처리기 로그, 그 밖은 같은 메시지 종류가 반복되는지",
    },
    false,
  ),
  PUSH_FAIL_RATE_HIGH: noSubject({
    label: "푸시 발송 실패율 높음",
    level: "URGENT",
    summary: "직전 확인 시간 동안 푸시 발송 실패 비율이 기준을 넘었습니다. 알림이 여러 사람에게 가지 않고 있을 수 있습니다.",
    check: "FCM 상태, worker 로그의 `FCM 발송 결과`와 알림의 실패 사유",
  }),
  EMERGENCY_CALL_BY_SEND_FAILURE: incident({
    label: "2차 담당자 발송 실패로 119(모의) 전환",
    level: "URGENT",
    summary: "2차 담당자에게 알림이 끝내 가지 않아 재확인 없이 119(모의) 신고로 넘겼습니다.",
    check: `${CHECK_INCIDENT}, 2차 담당자의 앱 로그인·푸시 토큰`,
  }),
  MOCK_119_CALL_FAILED: incident({
    label: "119(모의) 접수 실패",
    level: "URGENT",
    summary: "119(모의) 신고 채널로 보냈지만 접수되지 않았습니다. 담당자 화면에 '직접 119에 전화' 안내가 뜹니다.",
    check: "모의 119 웹훅 설정과 worker 로그(사건 ID로 검색)",
  }),
  // [제안] 신고 내용 암호화 실패로 신고 내용 없이 접수함(F-ESC-07 2번, 부록 B 360번, #306). 사유 `ENCRYPT_FAILED`, 사건마다 한 번.
  EMERGENCY_CALL_PAYLOAD_MISSING: incident({
    label: "119(모의) 신고 내용 없이 접수",
    level: "URGENT",
    summary: "신고 내용을 암호화하지 못해 신고 내용 없이 119(모의)에 접수했습니다. 접수 자체는 이어졌고 관리자 화면에서 신고 내용을 볼 수 없습니다.",
    check: "KMS·암호화 설정과 worker 로그(사건 ID로 검색)",
  }),
  REPORT_DELIVERY_FAILED: subjectOf(
    { label: "보고서 전달 실패", level: "CHECK", summary: "만든 보고서를 받는 사람에게 전달하지 못했습니다.", check: "worker 보고서 큐 로그(보고서 번호로 검색)" },
    "REPORT",
    "보고서 번호",
  ),
  CALL_HOLD_ENTERED: incident({
    label: "119 신고 보류",
    level: "URGENT",
    summary: "119로 넘길 차례였지만 바로 보내지 않고 보류했습니다. 1·2차 담당자에게 함께 알렸고, 정해진 시간 뒤 다시 확인해 위험하면 119로 넘깁니다.",
    check: `${CHECK_INCIDENT}. 사유가 하루 상한이면 같은 대상자의 오늘 신고 수`,
  }),
  SYSTEM_CAP_DEFERRED: incident({
    label: "시스템 전체 119 상한으로 미룸",
    level: "URGENT",
    summary: "짧은 시간에 전체 자동 신고가 상한을 넘어 이 사건의 119를 미뤘습니다. 잠시 뒤 재확인부터 다시 합니다.",
    check: "같은 시간대에 119가 몰린 까닭(오탐 몰림·시험 사건)과 관리자 웹 사건 목록",
  }),
  SCORE_MISMATCH_REPEATED: subjectOf(
    {
      label: "같은 기기의 낙상 점수 불일치 연속",
      level: "CHECK",
      summary: "감지 앱이 보낸 낙상 점수와 서버가 다시 계산한 점수가 같은 기기에서 연달아 맞지 않았습니다. 사건은 만들어지고 119 전에 보류를 거칩니다.",
      check: `${CHECK_DEVICE}. 시연(앉아도 감지) 민감도에서는 늘 생김`,
    },
    "DEVICE",
    "기기 번호",
  ),
  ASSIGNEES_ALL_ABSENT: incident({
    label: "1·2차 담당자 모두 부재",
    level: "CHECK",
    summary: "1·2차 담당자가 모두 부재로 설정돼 있어 부재를 적용하지 않고 정상 체인으로 알렸습니다. 담당자가 늦게 볼 수 있습니다.",
    check: `${CHECK_INCIDENT}, 관리자 웹 대상자 상세의 배정 탭(부재 표시). 필요하면 재배정`,
  }),
  INCIDENT_STALE_24H: incident({
    label: "24시간 지나 이어 가지 않은 사건",
    level: "URGENT",
    summary: "장애 등으로 멈췄던 사건이 감지된 지 24시간을 넘겨, 체인을 자동으로 이어 가지 않고 여기에만 알립니다.",
    check: `${CHECK_INCIDENT}. 대상자 상태를 사람이 직접 확인`,
  }),
  UNKNOWN_NEXT_ACTION: incident({
    label: "처리기가 없는 다음 동작",
    level: "URGENT",
    summary: "사건에 저장된 다음 동작에 맞는 처리기가 없어 사건이 그 자리에 멈췄습니다. 배포 버전이 섞였을 가능성이 큽니다.",
    check: `${CHECK_INCIDENT}, api·worker 배포 버전`,
  }),
  // [제안] 재확인에서 위험 지속인데 자동 신고 조건을 채우지 못해 체인이 멈춘 사건(#298). 명세 표에 아직 없는 종류입니다.
  AUTO_CALL_NOT_ELIGIBLE: incident({
    label: "위험 지속이지만 자동 신고 조건 미달",
    level: "URGENT",
    summary: "재확인에서 아직 위험하다고 봤지만 자동 신고 조건(낙상 점수 등)을 못 채워 119를 보내지 않았습니다. 1·2차 담당자에게 함께 알렸습니다.",
    check: `${CHECK_INCIDENT}. 담당자가 조치했는지`,
  }),
  DEVICE_OFFLINE_30MIN: subjectOf(
    { label: "감지 기기 연결 끊김 지속", level: "CHECK", summary: "감지 기기의 연결이 30분 넘게 끊겨 있습니다.", check: `${CHECK_DEVICE}, 기기 전원·네트워크` },
    "DEVICE",
    "기기 번호",
  ),
  DEVICE_APP_VERSION_BELOW_MIN: subjectOf(
    { label: "감지 앱 최소 버전 미달", level: "CHECK", summary: "감지 앱이 서버가 요구하는 최소 버전보다 낮습니다.", check: "관리자 웹 기기 상세의 앱 버전, 감지 앱 업데이트" },
    "DEVICE",
    "기기 번호",
  ),
  AUTH_FAILURE_BURST: noSubject({
    label: "여러 폰의 인증 실패 몰림",
    level: "CHECK",
    summary: "짧은 시간에 여러 폰에서 인증 실패가 몰렸습니다. 공격이나 토큰 설정 문제일 수 있습니다.",
    check: "감사 로그의 인증 실패, api 로그",
  }),
  FALL_RECORD_REJECTED: subjectOf(
    { label: "낙상 기록을 받지 않음", level: "CHECK", summary: "감지 기기가 보낸 낙상 기록을 서버가 받지 않았습니다. 사건이 만들어지지 않았습니다.", check: CHECK_DEVICE },
    "DEVICE",
    "기기 번호",
  ),
  FALSE_AUTO_CALL_REPEATED: subjectOf(
    { label: "같은 대상자의 잘못된 자동 신고 반복", level: "CHECK", summary: "같은 대상자에게 잘못 나간 자동 신고가 정해진 기간 안에 기준 건수를 넘었습니다.", check: "관리자 웹 대상자 상세의 사건 기록과 감지 설정" },
    "RECIPIENT",
    "대상자 번호",
  ),
  // [제안] 대상자 한 명의 도움 요청이 1시간 상한(`help.request_max_per_hour`)을 넘음(F-DET-05, 보안 SR-35, #170). 명세 표에 아직 없는 종류입니다.
  HELP_REQUEST_LIMITED: subjectOf(
    {
      label: "도움 요청 1시간 상한 초과",
      level: "CHECK",
      summary: "대상자 한 명의 도움 요청이 1시간 상한을 넘어 새 사건을 만들지 않았습니다. 1차 담당자에게 일반 알림을 보냈습니다.",
      check: "관리자 웹 대상자 상세의 사건 기록, 대상자 상태를 담당자가 직접 확인했는지",
    },
    "RECIPIENT",
    "대상자 번호",
  ),
  BACKUP_CODE_LOGIN: subjectOf(
    { label: "백업 코드로 로그인", level: "CHECK", summary: "계정이 2단계 인증 대신 백업 코드로 로그인했습니다.", check: "감사 로그(계정 번호로 검색), 본인이 쓴 것인지" },
    "ACCOUNT",
    "계정 번호",
  ),
  AUDIT_EMERGENCY_RECORD: incident({
    label: "감사 로그 비상 기록",
    level: "URGENT",
    summary: "감사 로그를 제때 저장하지 못해 비상 기록으로 남기고 화면을 보여 줬습니다.",
    check: "DB 상태와 api 로그(사건 ID로 검색)",
  }),
  CONFIG_INVALID: noSubject({
    label: "설정값 이상",
    level: "URGENT",
    summary: "설정을 읽거나 검사하다 문제가 생겼습니다. 서버가 처음 값이나 이전 값으로 동작할 수 있습니다.",
    check: "api·worker 시작 로그, config/detection.yaml 배포본",
  }),
  // [제안] 저장된 LLM 모델 별칭이 허용 목록에 없어 처음 값으로 부름(F-ADM-04, 부록 B 287번). 사유 `LLM_MODEL_NOT_ALLOWED`, 구분 값 `{작업}:{별칭}`이라 작업·별칭마다 한 번입니다(부록 B 317번, #417 `llm-models.ts`).
  LLM_MODEL_FALLBACK: noSubject({
    label: "LLM 모델을 처음 값으로 대체",
    level: "INFO",
    summary: "관리자가 고른 LLM 모델 별칭이 허용 목록에 없어 처음 값으로 불렀습니다. 보고서는 그대로 만들어집니다.",
    check: "관리자 웹 LLM 설정",
  }),
  // [제안] 같은 기기의 보안 이벤트 몰림(#406, 부록 B 337번). 사유는 `SECURITY_EVENTS_{건수}`, 구분 값은 창 번호라 창마다 한 번 갑니다.
  DEVICE_SECURITY_EVENT_BURST: subjectOf(
    {
      label: "같은 기기의 보안 이벤트 몰림",
      level: "CHECK",
      summary: "한 감지 기기에서 짧은 시간에 보안 이벤트가 기준 건수 이상 쌓였습니다. 재확인 좌표 거부, 점수 불일치, 너무 늦은 기록 등이 모두 셉니다.",
      check: `${CHECK_DEVICE}. 감사 로그의 동작 코드(DEVICE_RECHECK_REJECTED 등)로 무엇이 쌓였는지`,
    },
    "DEVICE",
    "기기 번호",
  ),
} as const satisfies Record<string, OpsAlertCatalogEntry>;

export type OpsAlertKind = keyof typeof OPS_ALERT_CATALOG;
export const OPS_ALERT_KINDS = Object.keys(OPS_ALERT_CATALOG) as OpsAlertKind[];

/** 사유·구분 값. 대문자 코드나 짧은 식별 문자열만 받아 문장(이름·주소·전화번호)이 들어올 수 없게 합니다. */
const reasonCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
const discriminator = z.string().regex(/^[A-Za-z0-9:_.-]{1,64}$/);

export const opsAlertInputSchema = z.strictObject({
  kind: z.enum(OPS_ALERT_KINDS as [OpsAlertKind, ...OpsAlertKind[]]),
  /** 사건 ID(또는 기기·대상자·계정·보고서 번호). 대상이 없는 종류는 `null` */
  subjectId: Uuid.nullish(),
  /** 큐 메시지 종류. 큐 메시지가 아니면 `null` */
  messageType: MessageType.nullish(),
  /** 체인 단계(1·2). 단계가 없으면 `null` */
  stage: Step.nullish(),
  /** 사유 코드(예: `FCM_UNAVAILABLE`) */
  reason: reasonCode,
  /** 같은 사건·종류라도 다시 알려야 할 때(예: 10분 단위, 하루 한 번) 구분하는 값. 중복 방지 키에만 쓰고 알림에는 싣지 않습니다. */
  discriminator: discriminator.nullish(),
  /** 로그에만 이어 붙입니다. 알림 내용에는 싣지 않습니다. */
  traceId: z.string().min(1).max(128).nullish(),
});

export type OpsAlertInput = z.input<typeof opsAlertInputSchema>;
export type ParsedOpsAlert = z.output<typeof opsAlertInputSchema>;

/** 종류와 대상 번호가 맞는지. 맞지 않으면 사유 문구를 돌려줍니다(값은 담지 않습니다). */
export function checkSubject(alert: ParsedOpsAlert): string | null {
  const entry = OPS_ALERT_CATALOG[alert.kind];
  const hasId = alert.subjectId !== null && alert.subjectId !== undefined;
  if (entry.subject === "NONE" && hasId) return "대상 번호가 없는 종류에 번호가 있음";
  if (entry.idRequired && !hasId) return "대상 번호가 필요한 종류에 번호가 없음";
  return null;
}

const LEVEL_MARK: Record<OpsAlertLevel, string> = { URGENT: "🔴 바로 확인", CHECK: "🟠 확인 필요", INFO: "🔵 참고" };

/** 큐 메시지 종류의 뜻(contracts `MessageType`). 없는 값은 코드만 보입니다. */
const MESSAGE_TYPE_TEXT: Record<string, string> = {
  PUSH_SEND: "알림 발송",
  ESCALATION_TIMER: "체인 타이머",
  INCIDENT_CLOSED: "사건 종료 후처리",
  LIVE_ROOM_CLOSE: "실시간 영상 방 닫기",
  LINK_EXPIRE: "링크 만료",
  REPORT_GENERATE: "보고서 만들기",
  REPORT_DELIVER: "보고서 전달",
  DOCUMENT_EXTRACT: "문서 내용 뽑기",
  REPORT_REJECTION_ANALYZE: "보고서 반려 분석",
  REPORT_INDEX: "보고서 검색 색인",
};

/** 체인 다음 동작(contracts `EscalationPhase`)의 뜻. 사유 `NO_HANDLER_{동작}`·`NOT_RESUMED_{동작}`에 씁니다. */
const PHASE_TEXT: Record<string, string> = {
  READ: "확인 대기",
  ACTION: "조치 대기",
  RECHECK: "재확인",
  UNOBSERVED: "상태를 볼 수 없음",
  CALL_HOLD: "119 보류",
  RECOVERY_RENOTICE: "회복 재알림",
  CALL_RETRY: "119 접수 재시도",
  CAP_DEFERRED: "전체 상한으로 미룸",
  DISPATCH_CHECK: "출동 확인",
  CLOSE_CHECK: "종료 확인",
  HELP_GRACE: "도움 요청 유예",
  LATE_HOLD_ALERTS: "늦게 처리된 119 보류 알림",
  LATE_DANGER_ALERTS: "늦게 처리된 위험 지속 알림",
  RECHECK_DANGER_ALERTS: "재확인 위험 지속 알림",
};

/** 사유 코드의 뜻. 부르는 쪽이 넘기는 값을 모은 것이고, 없는 값은 코드만 보입니다. */
const REASON_TEXT: Record<string, string> = {
  // DLQ 처리 결과(`dlq.ts`의 `DlqHandledReason`)
  ADVANCED_TO_SECOND: "1차 발송 실패라 2차로 넘김",
  ESCALATED_119: "2차 발송 실패라 119(모의)로 넘김",
  CALL_HELD: "119 보류 중이라 119로 넘기지 않음",
  ALREADY_ADVANCED: "사건이 이미 다음 단계로 갔거나 끝나 할 일 없음",
  STALE_HELD: "너무 늦은 메시지라 넘기지 않고 멈춘 단계를 다시 알림",
  OTHER_RECIPIENT_RECEIVED: "다른 담당자가 알림을 받아 119로 넘기지 않음",
  WAITING_OTHER_RECIPIENTS: "다른 담당자 발송 결과를 기다림",
  NO_CHAIN_EFFECT: "119 체인과 상관없는 메시지라 지우기만 함",
  TIMER_RERUN: "타이머를 다시 실행해 사건을 이어 감",
  TIMER_RETRY_FAILED: "타이머를 다시 실행하지 못해 주기 점검에 맡김",
  UNKNOWN_MESSAGE: "모르는 형식의 메시지라 지움",
  CALL_FUNCTION_OFF: "119 접수 기능이 꺼져 있어 처리하지 못해 남김",
  PROCESSING_FAILED: "처리하지 못해 DLQ에 남김(잠시 뒤 다시 시도)",
  // 119 보류·상한
  DAILY_CAP: "같은 대상자의 하루 자동 신고 상한에 닿음",
  MISMATCH: "낙상 점수 불일치 사건",
  DISPATCH_NO_REPLY: "현장 출동 뒤 도착 여부 답이 없음",
  CALL_HOLD_UNREACHED: "보류 알림이 담당자 누구에게도 닿지 않음",
  SYSTEM_CALL_CAP: "시스템 전체 자동 신고 상한에 닿음",
  SCORE_BELOW_HIGH_THRESHOLD: "낙상 점수가 자동 신고 기준보다 낮음",
  TYPE_NOT_AUTO_CALL: "자동 신고하지 않는 사건 종류",
  // 기기
  SCORE_MISMATCH: "감지 앱 점수와 서버 재계산 점수가 연달아 다름",
  APP_VERSION_BELOW_MIN: "앱 버전이 최소 버전보다 낮음",
  RECIPIENT_NOT_ACTIVE: "기기에 연결된 대상자가 사용 중이 아님",
  VALIDATION_FAILED: "기록 형식 검사 실패",
  EVENT_TOO_OLD: "24시간 넘게 늦게 온 기록",
  OFFLINE_ESCALATED: "끊김이 이어져 1·2차·관리자에게 다시 알림",
  OFFLINE_REPEAT: "끊김이 계속되어 다시 알림",
  // 119(모의) 접수
  TRANSPORT_ERROR: "신고 채널 호출 오류",
  RATE_LIMIT_EXCEEDS_WINDOW: "신고 채널 호출 한도에 걸려 기다릴 시간이 너무 김",
  TIMEOUT: "신고 채널이 제한시간 안에 답하지 않음",
  NETWORK: "신고 채널에 연결하지 못함(네트워크 오류)",
  CALL_FAILED: "신고 채널 호출 실패(알 수 없는 사유)",
  // 감사 로그·설정
  AUDIT_SAVE_TIMEOUT: "감사 로그 저장 시간 초과",
  AUDIT_SAVE_FAILED: "감사 로그 저장 실패",
  CONFIG_FILE_INVALID: "설정 파일 검사 실패",
  LLM_ALLOWED_MODELS_INVALID: "LLM 허용 목록(LLM_ALLOWED_MODELS)이나 처음 값(LLM_MODEL·LLM_CHAT_MODEL)에 글자 규칙에 맞지 않는 별칭이 있어 고를 수 있는 목록에서 빼고 켬",
  LLM_MODEL_NOT_ALLOWED: "저장된 LLM 모델 별칭이 허용 목록에 없음",
  FIELD_KMS_PROBE_FAILED: "개인정보 암호화 키(KMS) 점검 실패",
};

/** 건수·동작이 붙는 사유 코드. 앞부분으로 뜻을 정하고 뒷부분을 읽기 쉽게 바꿉니다. */
function dynamicReasonText(reason: string): string | null {
  const events = /^SECURITY_EVENTS_(\d+)$/.exec(reason);
  if (events) return `최근 보안 이벤트 ${events[1]}건`;
  // 모의 119 웹훅의 HTTP 응답 상태(`emergency-call/webhook.ts`)
  const http = /^HTTP_(\d{3})$/.exec(reason);
  if (http) return http[1] === "429" ? "신고 채널 호출 한도 초과(HTTP 429)" : `신고 채널이 오류로 답함(HTTP ${http[1]})`;
  const noHandler = /^NO_HANDLER_([A-Z_]+)$/.exec(reason);
  if (noHandler) return `'${PHASE_TEXT[noHandler[1]!] ?? noHandler[1]}' 처리기가 없음`;
  const notResumed = /^NOT_RESUMED_([A-Z_]+)$/.exec(reason);
  if (notResumed) return `'${PHASE_TEXT[notResumed[1]!] ?? notResumed[1]}'에서 멈춘 사건을 이어 가지 않음`;
  return null;
}

/** DLQ 정리 알림은 사유로 급한 정도가 갈립니다. 처리하지 못해 남긴 것만 바로 보고, 할 일 없이 지운 것은 참고입니다. */
const DLQ_REASON_LEVEL: Record<string, OpsAlertLevel> = {
  CALL_FUNCTION_OFF: "URGENT",
  PROCESSING_FAILED: "URGENT",
  TIMER_RETRY_FAILED: "URGENT",
  ESCALATED_119: "URGENT",
  NO_CHAIN_EFFECT: "INFO",
  ALREADY_ADVANCED: "INFO",
  TIMER_RERUN: "INFO",
};

/** 알림의 급한 정도. 종류의 값이 기본이고, DLQ 정리만 사유로 바꿉니다. */
export function opsAlertLevel(alert: Pick<ParsedOpsAlert, "kind" | "reason">): OpsAlertLevel {
  const base = OPS_ALERT_CATALOG[alert.kind].level;
  return alert.kind === "DLQ_MESSAGE_HANDLED" ? (DLQ_REASON_LEVEL[alert.reason] ?? base) : base;
}

/** 사유 코드를 사람이 읽는 말로. 모르는 코드는 null(코드 줄에만 보임). */
export function opsAlertReasonText(reason: string): string | null {
  return REASON_TEXT[reason] ?? dynamicReasonText(reason);
}

/**
 * 알림 내용(Discord 메시지 본문). 제목, 무슨 일, 사유(뜻), 대상 번호, 메시지 종류·단계(있을 때만), 확인할 것, 코드 줄 순입니다.
 * 고정 문구와 코드·번호만 있고 이름·주소·전화번호가 들어갈 자리는 없습니다(F-NTF-05).
 */
export function renderOpsAlert(alert: ParsedOpsAlert): string {
  const entry: OpsAlertCatalogEntry = OPS_ALERT_CATALOG[alert.kind];
  const reasonText = opsAlertReasonText(alert.reason);
  const lines = [`**${LEVEL_MARK[opsAlertLevel(alert)]} · [앱 운영] ${entry.label}**`, entry.summary, `- 사유: ${reasonText ?? alert.reason}`];
  if (entry.subjectLabel !== null && alert.subjectId) {
    lines.push(`- ${entry.subjectLabel}: \`${alert.subjectId}\``);
  }
  if (alert.messageType) {
    lines.push(`- 메시지 종류: ${MESSAGE_TYPE_TEXT[alert.messageType] ?? alert.messageType}`);
  }
  if (alert.stage) {
    lines.push(`- 단계: ${alert.stage}차`);
  }
  lines.push(`- 확인할 것: ${entry.check}`);
  const codes = [alert.kind, alert.messageType, alert.reason].filter((v): v is string => Boolean(v));
  lines.push(`코드: \`${codes.join(" · ")}\``);
  return lines.join("\n");
}

/** 중복 방지 키. 종류·대상·메시지 종류·단계(·구분 값)가 같으면 같은 알림입니다. 사유는 넣지 않습니다. */
export function opsAlertDedupeKey(alert: ParsedOpsAlert): string {
  const parts = ["OPS_ALERT", alert.kind, alert.subjectId ?? "-", alert.messageType ?? "-", String(alert.stage ?? "-")];
  if (alert.discriminator) parts.push(alert.discriminator);
  return parts.join(":");
}
