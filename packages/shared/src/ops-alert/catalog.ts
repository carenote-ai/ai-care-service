import { MessageType, Step, Uuid } from "@ai-care/contracts";
import { z } from "zod";

// 운영·장애 알림(F-NTF-05)의 종류와 내용 형식. 알림 내용은 대상 번호, 메시지 종류, 단계, 사유뿐입니다.
// 이름·주소·전화번호는 값이 들어갈 자리가 없도록, 모든 값을 UUID나 대문자 코드로만 받습니다.

/** 대상 번호가 가리키는 것. 사건 알림은 사건 ID, 그 밖은 그 번호만 싣습니다. */
export type OpsAlertSubject = "INCIDENT" | "DEVICE" | "RECIPIENT" | "ACCOUNT" | "REPORT" | "NONE";

export interface OpsAlertCatalogEntry {
  /** 알림 첫 줄에 보이는 이름 */
  readonly label: string;
  readonly subject: OpsAlertSubject;
  /** 알림에 적는 대상 줄 이름. 대상이 없으면 null */
  readonly subjectLabel: string | null;
  /** 대상 번호가 꼭 있어야 하는지. DLQ 메시지는 사건에 묶이지 않은 것(보고서 큐)도 있어 없어도 됩니다. */
  readonly idRequired: boolean;
}

const incident = (label: string, idRequired = true): OpsAlertCatalogEntry => ({ label, subject: "INCIDENT", subjectLabel: "사건 ID", idRequired });
const subjectOf = (label: string, subject: Exclude<OpsAlertSubject, "INCIDENT" | "NONE">, subjectLabel: string): OpsAlertCatalogEntry => ({
  label,
  subject,
  subjectLabel,
  idRequired: true,
});
const noSubject = (label: string): OpsAlertCatalogEntry => ({ label, subject: "NONE", subjectLabel: null, idRequired: false });

/** 명세 03 F-NTF-05가 알리라고 한 것들. 부르는 쪽은 각 기능 이슈가 맡습니다. */
export const OPS_ALERT_CATALOG = {
  PUSH_SEND_FAILED: incident("푸시 발송 실패"),
  DLQ_MESSAGE_HANDLED: incident("DLQ 메시지 처리", false),
  EMERGENCY_CALL_BY_SEND_FAILURE: incident("발송 실패로 119 전환"),
  MOCK_119_CALL_FAILED: incident("모의 119 호출 실패"),
  REPORT_DELIVERY_FAILED: subjectOf("보고서 전달 실패", "REPORT", "보고서 번호"),
  CALL_HOLD_ENTERED: incident("119 보류에 들어간 사건"),
  SYSTEM_CAP_DEFERRED: incident("시스템 전체 상한으로 미룬 사건"),
  SCORE_MISMATCH_REPEATED: subjectOf("점수 불일치 연속 2건", "DEVICE", "기기 번호"),
  INCIDENT_STALE_24H: incident("24시간이 넘어 잇지 않은 사건"),
  UNKNOWN_NEXT_ACTION: incident("모르는 다음 동작 값"),
  // [제안] 재확인에서 위험 지속인데 자동 신고 조건을 채우지 못해 체인이 멈춘 사건(#298). 명세 표에 아직 없는 종류입니다.
  AUTO_CALL_NOT_ELIGIBLE: incident("자동 신고 조건 미충족으로 멈춘 사건"),
  DEVICE_OFFLINE_30MIN: subjectOf("기기 끊김 30분", "DEVICE", "기기 번호"),
  DEVICE_APP_VERSION_BELOW_MIN: subjectOf("감지 앱 최소 버전 미달", "DEVICE", "기기 번호"),
  AUTH_FAILURE_BURST: noSubject("여러 폰의 인증 실패 몰림"),
  FALL_RECORD_REJECTED: subjectOf("낙상 기록 거부", "DEVICE", "기기 번호"),
  FALSE_AUTO_CALL_REPEATED: subjectOf("잘못된 자동 신고 2건", "RECIPIENT", "대상자 번호"),
  // [제안] 대상자 한 명의 도움 요청이 1시간 상한(`help.request_max_per_hour`)을 넘음(F-DET-05, 보안 SR-35, #170). 명세 표에 아직 없는 종류입니다.
  HELP_REQUEST_LIMITED: subjectOf("도움 요청 1시간 상한 초과", "RECIPIENT", "대상자 번호"),
  BACKUP_CODE_LOGIN: subjectOf("백업 코드 로그인", "ACCOUNT", "계정 번호"),
  AUDIT_EMERGENCY_RECORD: incident("감사 로그 비상 기록"),
  CONFIG_INVALID: noSubject("설정값 이상"),
  // [제안] 저장된 LLM 모델 별칭이 허용 목록에 없어 처음 값으로 부름(F-ADM-04, 부록 B 287번). 중복 방지 키의 작업·별칭 칸을 채우는 방법은 #417이 정합니다.
  LLM_MODEL_FALLBACK: noSubject("LLM 모델 별칭을 처음 값으로 대체"),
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

/** 알림 내용(Discord 메시지 본문). 줄마다 정해진 이름과 코드만 있습니다. */
export function renderOpsAlert(alert: ParsedOpsAlert): string {
  const entry: OpsAlertCatalogEntry = OPS_ALERT_CATALOG[alert.kind];
  const lines = [`[운영 알림] ${entry.label}`, `- 종류: ${alert.kind}`];
  if (entry.subjectLabel !== null && alert.subjectId) {
    lines.push(`- ${entry.subjectLabel}: ${alert.subjectId}`);
  }
  lines.push(`- 메시지 종류: ${alert.messageType ?? "-"}`, `- 단계: ${alert.stage ?? "-"}`, `- 사유: ${alert.reason}`);
  return lines.join("\n");
}

/** 중복 방지 키. 종류·대상·메시지 종류·단계(·구분 값)가 같으면 같은 알림입니다. 사유는 넣지 않습니다. */
export function opsAlertDedupeKey(alert: ParsedOpsAlert): string {
  const parts = ["OPS_ALERT", alert.kind, alert.subjectId ?? "-", alert.messageType ?? "-", String(alert.stage ?? "-")];
  if (alert.discriminator) parts.push(alert.discriminator);
  return parts.join(":");
}
