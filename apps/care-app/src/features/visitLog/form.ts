// CW-020 안부확인 폼의 칸 만들기와 검증 (명세 04 F-VLOG-01·02, 이슈 #138).
// - 칸은 `GET /visit-log-schema` 응답(`fields`, `jsonSchema`)으로만 만듭니다. 정의에 칸을 더하면 폼에도 나타납니다(정의를 폼에 적지 않음).
// - 검증은 서버(`POST /visit-logs`)와 같은 순서·같은 함수입니다: 요청 형식(contracts zod `VisitLogCreateRequest`)이 맞지 않으면 그 사유만,
//   맞으면 기본값(`applyVisitLogDefaults`) 뒤 조건 규칙(`findVisitLogProblems`)과 날짜 범위(`isVisitDateInRange`). 앱에 따로 규칙을 쓰지 않습니다.
import {
  VisitLogCreateRequest,
  VisitLogUpdateRequest,
  applyVisitLogDefaults,
  findVisitLogProblems,
  isVisitDateInRange,
  type DuplicateResolution,
  type VisitLogDetail,
  type VisitLogRuleInput,
  type VisitLogSchemaResponse,
  type VisitLogStatus,
} from "@ai-care/contracts";
import { ApiError } from "../../api/index.js";
import { BOOLEAN_LABELS, CHOICE_LABELS, fieldLabel } from "./labels.js";

/** 칸 이름 → 값. 비었으면 `null`. 숫자 칸에 숫자가 아닌 글자를 넣으면 글자 그대로 두어 형식 검사에 걸리게 합니다. */
export type VisitLogDraft = Record<string, unknown>;

export type FieldKind = "choice" | "boolean" | "integer" | "number" | "text";

export interface FormField {
  name: string;
  label: string;
  kind: FieldKind;
  /** 선택형 칸의 선택지(값과 화면 이름) */
  options: Array<{ value: string; label: string }>;
  /** 이 제공 형태일 때만 보이는 칸. 둘 다면 `null` */
  serviceType: "VISIT" | "PHONE" | null;
}

/** 폼이 따로 자리를 잡아 그리는 칸(일자, 제공 형태, 시작·종료, 메모). 나머지는 정의 순서대로 그립니다(명세 05장 `CW-020` 순서). */
export const PLACED_FIELDS: ReadonlySet<string> = new Set(["visitDate", "serviceType", "startTime", "endTime", "memo"]);

export interface FormProblem {
  field: string;
  reason: string;
}

type JsonSchemaNode = { type?: string | string[]; anyOf?: JsonSchemaNode[]; oneOf?: JsonSchemaNode[]; enum?: unknown[] };

function typesOf(node: JsonSchemaNode | undefined): Set<string> {
  const out = new Set<string>();
  if (!node) return out;
  if (Array.isArray(node.type)) node.type.forEach((t) => out.add(t));
  else if (node.type) out.add(node.type);
  for (const part of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) typesOf(part).forEach((t) => out.add(t));
  return out;
}

function kindOf(schema: VisitLogSchemaResponse, name: string, hasChoices: boolean): FieldKind {
  if (hasChoices) return "choice";
  const properties = (schema.jsonSchema as { properties?: Record<string, JsonSchemaNode> }).properties ?? {};
  const types = typesOf(properties[name]);
  if (types.has("boolean")) return "boolean";
  if (types.has("integer")) return "integer";
  if (types.has("number")) return "number";
  return "text";
}

/** 정의의 칸 전부를 정의 순서대로. */
export function formFieldsOf(schema: VisitLogSchemaResponse): FormField[] {
  return schema.fields.map((field) => {
    const kind = kindOf(schema, field.name, field.choices !== null);
    const options =
      kind === "choice"
        ? (field.choices ?? []).map((value) => ({ value, label: CHOICE_LABELS[field.name]?.[value] ?? value }))
        : kind === "boolean"
          ? [
              { value: "true", label: BOOLEAN_LABELS.true },
              { value: "false", label: BOOLEAN_LABELS.false },
            ]
          : [];
    return { name: field.name, label: fieldLabel(field.name), kind, options, serviceType: field.serviceType };
  });
}

/** 지금 제공 형태에서 보이는 칸(따로 자리를 잡는 칸 제외). 제공 형태를 아직 고르지 않았으면 공통 칸만. */
export function visibleFields(fields: readonly FormField[], serviceType: unknown): { common: FormField[]; typed: FormField[] } {
  const rest = fields.filter((f) => !PLACED_FIELDS.has(f.name));
  return {
    common: rest.filter((f) => f.serviceType === null),
    typed: rest.filter((f) => f.serviceType !== null && f.serviceType === serviceType),
  };
}

/** 한국 날짜(`YYYY-MM-DD`). 기기 시간대와 상관없이 한국 기준입니다. 서버는 DB 시각으로 다시 확인합니다. */
export function todayKst(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** 한국 시각 `HH:mm`. "시작"·"종료" 버튼이 씁니다. */
export function nowHhmmKst(now: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
}

/** `days`일 전 한국 날짜. 날짜 고르기의 가장 이른 날입니다. */
export function daysBeforeKst(today: string, days: number): string {
  const ms = Date.parse(`${today}T00:00:00Z`) - days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** 소요 시간(분). 둘 중 하나가 비었거나 형식이 아니면 `null`. 자정을 넘기면 다음 날로 봅니다. */
export function durationMinutes(start: unknown, end: unknown): number | null {
  const toMin = (v: unknown) => {
    const m = typeof v === "string" ? /^(\d{2}):(\d{2})$/.exec(v) : null;
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const s = toMin(start);
  const e = toMin(end);
  if (s === null || e === null) return null;
  return e >= s ? e - s : e + 24 * 60 - s;
}

/** 새 폼의 처음 값: 모든 칸 `null`, 일자는 오늘. */
export function emptyDraft(schema: VisitLogSchemaResponse, today: string): VisitLogDraft {
  const draft: VisitLogDraft = {};
  for (const field of schema.fields) draft[field.name] = null;
  draft.visitDate = today;
  return draft;
}

/** 저장된 기록으로 채운 폼(수정 모드). */
export function draftFromDetail(schema: VisitLogSchemaResponse, detail: VisitLogDetail): VisitLogDraft {
  const draft: VisitLogDraft = {};
  const values = detail.fields as Record<string, unknown>;
  for (const field of schema.fields) draft[field.name] = values[field.name] ?? null;
  return draft;
}

/** 입력칸 글자 → 값. 숫자 칸은 숫자로 바꾸고, 빈 글자는 `null`. */
export function parseInput(kind: FieldKind, text: string): unknown {
  if (text.trim() === "") return null;
  if (kind === "integer" || kind === "number") {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  return text;
}

/**
 * 폼 값 → 요청의 항목 값. 정의에 있는 칸만 보내고, 지금 제공 형태에 맞지 않는(숨긴) 칸은 `null`로 보냅니다.
 * 제공 형태를 바꾸기 전에 고른 값이 남아 서버가 `NOT_FOR_SERVICE_TYPE`로 거절하지 않게 합니다.
 */
export function requestFieldsOf(schema: VisitLogSchemaResponse, draft: VisitLogDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of schema.fields) {
    const hidden = field.serviceType !== null && field.serviceType !== draft.serviceType;
    out[field.name] = hidden ? null : (draft[field.name] ?? null);
  }
  return out;
}

/** `POST /visit-logs` 본문. 기본값(식사 거름이면 끼니 수 0)은 서버와 같은 함수로 채웁니다. */
export function createBodyOf(
  schema: VisitLogSchemaResponse,
  draft: VisitLogDraft,
  recipientId: string | null,
  duplicateResolution: DuplicateResolution | null,
): Record<string, unknown> {
  const body: VisitLogRuleInput & Record<string, unknown> = {
    ...requestFieldsOf(schema, draft),
    recipientId,
    schemaVersion: schema.schemaVersion,
    duplicateResolution,
  };
  return applyVisitLogDefaults(body);
}

/** `PATCH /visit-logs/{visitLogId}` 본문. 확정된 기록은 방문일을 바꾸지 않으므로 싣지 않습니다. */
export function updateBodyOf(schema: VisitLogSchemaResponse, draft: VisitLogDraft): Record<string, unknown> {
  const rest: VisitLogRuleInput & Record<string, unknown> = requestFieldsOf(schema, draft);
  delete rest.visitDate;
  return applyVisitLogDefaults(rest);
}

/** zod 오류 → 서버의 400 `details.fields`와 같은 모양(칸 경로, 사유 코드). */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** 형식 사유. 비워 둔 칸이 형식에 걸린 것(고르지 않은 제공 형태 등)은 형식 안내가 아니라 `REQUIRED`로 보입니다(#1052). */
function zodProblems(issues: ReadonlyArray<{ path: PropertyKey[]; code: string }>, draft: VisitLogDraft): FormProblem[] {
  return issues.map((issue) => {
    const field = issue.path.map(String).join(".");
    return { field, reason: issue.path.length === 1 && isBlank(draft[field]) ? "REQUIRED" : issue.code };
  });
}

/**
 * 새 기록 저장 전 검사. 서버(`POST /visit-logs`)와 같은 순서·같은 함수: 형식이 틀리면 형식 사유만, 맞으면 조건 규칙과 날짜 범위.
 * 비었으면 통과입니다. `today`는 한국 날짜이고, 서버는 DB 날짜로 다시 봅니다.
 */
export function validateCreate(schema: VisitLogSchemaResponse, draft: VisitLogDraft, recipientId: string | null, today: string): FormProblem[] {
  const parsed = VisitLogCreateRequest.safeParse(createBodyOf(schema, draft, recipientId, null));
  if (!parsed.success) return zodProblems(parsed.error.issues, draft);
  const problems: FormProblem[] = findVisitLogProblems(applyVisitLogDefaults(parsed.data));
  if (!isVisitDateInRange(parsed.data.visitDate, today, schema.rules.backdateDays)) problems.push({ field: "visitDate", reason: "DATE_OUT_OF_RANGE" });
  return problems;
}

/**
 * 수정 전 검사. 서버(`PATCH`)와 같습니다: 형식을 먼저 보고, 확정(`CONFIRMED`)된 기록만 고친 뒤의 기록 전체를 조건 규칙으로 봅니다(날짜 범위는 보지 않음).
 * 확인 전 추출 초안(`DRAFT`)은 덜 채운 기록을 받는 단계라 형식만 보고, 조건 규칙은 확인 완료(`CW-031`)에서 서버가 검사합니다(이슈 #400).
 */
export function validateUpdate(schema: VisitLogSchemaResponse, draft: VisitLogDraft, status: VisitLogStatus): FormProblem[] {
  const parsed = VisitLogUpdateRequest.safeParse(updateBodyOf(schema, draft));
  if (!parsed.success) return zodProblems(parsed.error.issues, draft);
  if (status !== "CONFIRMED") return [];
  return findVisitLogProblems(applyVisitLogDefaults({ ...requestFieldsOf(schema, draft), ...parsed.data }));
}

/** 서버의 400 `VALIDATION_FAILED`에서 칸별 사유를 꺼냅니다. 아니면 `null`. */
export function problemsFromError(error: unknown): FormProblem[] | null {
  if (!(error instanceof ApiError) || error.code !== "VALIDATION_FAILED") return null;
  const fields = (error.details as { fields?: unknown } | null)?.fields;
  if (!Array.isArray(fields)) return null;
  return fields
    .filter((f): f is { field: string; reason: string } => typeof f?.field === "string" && typeof f?.reason === "string")
    .map(({ field, reason }) => ({ field, reason }));
}

/** 409 `VISIT_LOG_DUPLICATE`면 기존 기록 ID. 아니면 `null`. */
export function duplicateOf(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "VISIT_LOG_DUPLICATE") return null;
  const id = (error.details as { existingVisitLogId?: unknown } | null)?.existingVisitLogId;
  return typeof id === "string" ? id : null;
}

const REASON_TEXT: Record<string, string> = {
  REQUIRED: "필수 항목입니다.",
  MEMO_REQUIRED: "건강 '이상'이나 특이사항 '있음'이면 메모를 적어 주세요.",
  NOT_FOR_SERVICE_TYPE: "이 제공 형태에서는 적지 않는 항목입니다.",
  DATE_OUT_OF_RANGE: "오늘부터 정해진 날짜 안에서만 입력할 수 있습니다.",
  NOT_EDITABLE: "확정된 기록에서는 바꿀 수 없는 항목입니다.",
  too_big: "값이 너무 큽니다.",
  too_small: "값이 너무 작습니다.",
};

/** 사유 코드 → 화면 문구. 모르는 코드(형식 오류)는 형식 안내로 보입니다. */
export function reasonText(reason: string): string {
  return REASON_TEXT[reason] ?? "형식이 맞지 않습니다.";
}

/** 칸 이름 → 사유(처음 것 하나). 메모 필수는 메모 칸에 보입니다. */
export function problemsByField(problems: readonly FormProblem[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of problems) if (!map.has(p.field)) map.set(p.field, reasonText(p.reason));
  return map;
}

/** 화면 안내에 쓰는 빠진 항목 이름들(중복 없이). */
export function problemLabels(problems: readonly FormProblem[]): string[] {
  return [...new Set(problems.map((p) => fieldLabel(p.field)))];
}

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;

/** `YYYY-MM-DD` → "12월 14일 (월)". 오늘이면 뒤에 " 오늘"을 붙입니다. */
export function visitDateLabel(date: string, today: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}월 ${d}일 (${weekday})${date === today ? " 오늘" : ""}`;
}

/**
 * 일자 고르기 목록: 오늘부터 `days`일 전까지(F-VLOG-02 `[제안]`, 정의의 `rules.backdateDays`). 최근 날짜가 위입니다.
 * 지금 값이 목록 밖이면(수정 모드의 오래된 기록) 맨 아래에 그 값도 둡니다.
 */
export function visitDateOptions(today: string, days: number, current: unknown): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  for (let i = 0; i <= days; i += 1) {
    const value = daysBeforeKst(today, i);
    out.push({ value, label: visitDateLabel(value, today) });
  }
  if (typeof current === "string" && !out.some((o) => o.value === current)) out.push({ value: current, label: visitDateLabel(current, today) });
  return out;
}
