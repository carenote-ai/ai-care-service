// CW-020 입력 폼. 안부확인 입력·수정(`CW-020`)과 추출 결과 확인(`CW-031`)이 함께 씁니다(명세 05장, #138·#157).
import type {
  DashboardItem,
  ExtractedVisitLogFields,
  DuplicateResolution,
  VisitLogCreateRequest,
  VisitLogDetail,
  VisitLogSaveResponse,
  VisitLogSchemaResponse,
  VisitLogUpdateRequest,
} from "@ai-care/contracts";
import { ActionBar, Alert, Button, ChoiceButtons, PickField, Stepper, TextInput } from "@ai-care/ui";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  createBodyOf,
  draftFromDetail,
  duplicateOf,
  durationMinutes,
  emptyDraft,
  formFieldsOf,
  nowHhmmKst,
  parseInput,
  problemsByField,
  problemsFromError,
  requestFieldsOf,
  todayKst,
  updateBodyOf,
  validateCreate,
  validateUpdate,
  visibleFields,
  visitDateOptions,
  type FormField,
  type FormProblem,
  type VisitLogDraft,
} from "./form.js";
import { requiredMissing } from "../documents/view.js";
import { fieldLabel } from "./labels.js";
import { useCreateVisitLog, useUpdateVisitLog } from "./queries.js";
import { useDraftAutosave } from "./useDraftAutosave.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { ROUTES } from "../../routes.js";
import type { HomeLocationState } from "../../pages/CW-010_CareWorkerHome/index.js";
import { DuplicateChoice } from "../../pages/CW-021_DuplicateChoice/index.js";

const fieldId = (name: string) => `vlog-field-${name}`;

/** 체온·혈압은 한 항목("체온·혈압")에 칸 셋을 둡니다(시안). 자리는 체온 칸이 잡습니다. */
const VITALS = ["temperatureC", "systolicBp", "diastolicBp"] as const;
const VITAL_LABELS: Record<(typeof VITALS)[number], { label: string; placeholder: string; unit: string }> = {
  temperatureC: { label: "체온", placeholder: "36.5", unit: "℃" },
  systolicBp: { label: "수축기 혈압", placeholder: "120", unit: "/" },
  diastolicBp: { label: "이완기 혈압", placeholder: "80", unit: "mmHg" },
};
/** 더하기·빼기 칸으로 넣는 숫자(시안). 범위는 시안의 값입니다. */
const STEPPERS: Record<string, { min: number; max: number; unit: string }> = {
  mealCount: { min: 0, max: 9, unit: "끼" },
  missedCallCount: { min: 1, max: 9, unit: "회" },
};
/** 이름 옆에 작게 붙이는 안내(시안: 주소 확인 "주소가 맞습니까"). 화면 읽기 이름은 정의의 이름 그대로입니다. */
const SHOWN_NAME: Record<string, { name: string; hint: string }> = {
  addressConfirmed: { name: "주소 확인", hint: "주소가 맞습니까" },
};

/** 빠진 항목이 걸린 칸 → 화면에서 옮겨 갈 자리(시작·종료는 한 줄, 혈압은 체온 자리). */
const anchorOf = (name: string) => (name === "endTime" ? "startTime" : name === "systolicBp" || name === "diastolicBp" ? "temperatureC" : name);

/** 빠진 항목으로 화면을 옮깁니다(명세 05장 `CW-020` 7). */
function scrollToField(name: string | undefined) {
  if (!name) return;
  const el = document.getElementById(fieldId(anchorOf(name)));
  el?.scrollIntoView?.({ block: "start", behavior: "smooth" });
}

/** 추출 결과의 표시 한 칸: 필수인데 비었음(원문에 없었는지 구분), 또는 확정할 수 없어 "확인 필요"(근거 문장) */
export interface FieldFlag {
  isMissing: boolean;
  /** 비어 있는 까닭이 원문에 없어서인지(`review.missing`). 아니면 사용자가 지웠거나 새로 필수가 된 칸입니다. */
  isFromSource: boolean;
  evidence: string | null;
}

/** `CW-031`이 이 폼을 쓸 때의 설정(명세 05장 `CW-031`: `CW-020`과 같은 폼에 추출값이 채워져 있음). */
export interface ReviewMode {
  /** `review.missing`: 원문 칸이 비어 있던 필수 항목 */
  missing: ReadonlySet<string>;
  /** `review.ambiguous`: 항목 → 근거 문장 */
  evidence: ReadonlyMap<string, string>;
  /** 고친 값을 저장한 뒤 부르는 확인 완료 */
  confirm: (resolution: DuplicateResolution | null) => Promise<VisitLogSaveResponse>;
  /** 확정 전에만 보이는 하단 고정 위의 칸("추출 결과 버리기") */
  extra?: ReactNode;
}

const flagClass = (flag: FieldFlag | undefined) => (flag?.isMissing ? "cn-q review miss" : flag?.evidence != null ? "cn-q review unsure" : "cn-q");

/** 이름 줄의 "원문에 없음"·"확인 필요" 표시 */
function FlagMark({ flag }: { flag: FieldFlag | undefined }) {
  if (flag?.isMissing) return <span className="cn-q-flag">{flag.isFromSource ? "원문에 없음" : "비어 있음"}</span>;
  return flag?.evidence != null ? <span className="cn-q-flag unsure">확인 필요</span> : null;
}

const Evidence = ({ flag }: { flag: FieldFlag | undefined }) => (flag?.evidence != null ? <p className="cn-q-quote">{`근거: ${flag.evidence}`}</p> : null);

/** 항목 한 개: 이름 줄(이름, "선택", 빠진 항목 표시) + 고르는 칸 */
function Question({ name, title, hint, required, error, flag, children }: { name: string; title: string; hint?: string; required: boolean; error?: string; flag?: FieldFlag; children: ReactNode }) {
  return (
    <div id={fieldId(name)} data-field={name} className={flagClass(flag)}>
      <p className="cn-q-name">
        {title}
        {hint ? <small>{hint}</small> : !required ? <small>선택</small> : null}
        {error ? <span className="cn-q-flag">{error}</span> : <FlagMark flag={flag} />}
      </p>
      <Evidence flag={flag} />
      {children}
    </div>
  );
}

interface FormProps {
  schema: VisitLogSchemaResponse;
  recipients: DashboardItem[];
  initialRecipientId: string | null;
  /** 수정 모드면 저장된 기록 */
  editing: VisitLogDetail | null;
  /** 추출 결과 확인(`CW-031`)이면. `editing`은 확인 전(`DRAFT`) 기록입니다. */
  review?: ReviewMode;
}

function saveMessage(resolution: DuplicateResolution | null, editing: boolean): string {
  if (editing) return "고친 내용을 저장했습니다.";
  if (resolution === "KEEP_EXISTING") return "기존 기록을 유지했습니다. 새 기록은 저장하지 않았습니다.";
  if (resolution === "REPLACE") return "새 기록으로 교체했습니다. 기존 기록은 지우지 않고 '교체됨'으로 남았습니다.";
  if (resolution === "KEEP_BOTH") return "두 기록을 모두 저장했습니다.";
  return "저장했습니다.";
}

export function VisitLogForm({ schema, recipients, initialRecipientId, editing, review }: FormProps) {
  const navigate = useNavigate();
  const memoHintId = useId();
  const today = todayKst(new Date());
  const fields = useMemo(() => formFieldsOf(schema), [schema]);
  const [draft, setDraft] = useState<VisitLogDraft>(() => (editing ? draftFromDetail(schema, editing) : emptyDraft(schema, today)));
  const [recipientId, setRecipientId] = useState<string | null>(editing?.recipientId ?? initialRecipientId);
  const [problems, setProblems] = useState<FormProblem[]>([]);
  const [skipOpen, setSkipOpen] = useState(false);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ visitLogId: string; message: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** 중복 선택 창(`CW-021`)이 열린 채로 다시 보낸 요청의 실패. 폼 아래 오류는 창 뒤에 가려지므로 창 안에 보입니다(이슈 #400). */
  const [duplicateFailure, setDuplicateFailure] = useState<string | null>(null);
  const create = useCreateVisitLog();
  const update = useUpdateVisitLog(editing?.visitLogId ?? "");
  const [confirming, setConfirming] = useState(false);
  const busy = create.isPending || update.isPending || confirming;

  // 입력 중인 내용을 기기에 임시 저장합니다(F-VLOG-06). 추출 결과 확인(`CW-031`)은 서버에 확인 전 기록이 있어 하지 않습니다.
  const { visitLogDraft } = useServices();
  const { me } = useSession();
  const autosave = useDraftAutosave({ store: visitLogDraft ?? null, userId: me?.id ?? null, visitLogId: editing?.visitLogId ?? null, enabled: !review });
  /** 사용자가 칸을 바꿨는지. 폼을 연 것만으로는 저장하지 않습니다. */
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current) autosave.record(draft, recipientId);
    // `autosave`는 그릴 때마다 새로 만들어지므로 의존 목록에 넣지 않고, 칸 값이 바뀔 때만 저장합니다.
  }, [draft, recipientId]);
  const resumeDraft = () => {
    const offer = autosave.accept();
    if (!offer) return;
    // 지금 정의에 있는 칸만 되돌립니다. 그 사이 정의에서 빠진 칸은 버립니다.
    setDraft((prev) => {
      const next = { ...prev };
      for (const name of Object.keys(prev)) if (name in offer.fields) next[name] = offer.fields[name];
      return next;
    });
    if (!editing) setRecipientId(offer.recipientId);
    setProblems([]);
  };

  /** 검토 모드에서 비어 있어 확인 완료를 막는 칸(명세 04 F-VLOG-01의 필수 조건 + 추출의 "누락") */
  const blocking = new Set<string>();
  if (review) {
    const values = requestFieldsOf(schema, draft);
    // 서버 확인 완료와 같은 필수 규칙만 씁니다. `review.missing`은 표시에만 씁니다.
    for (const name of requiredMissing(values as ExtractedVisitLogFields)) blocking.add(name);
  }
  const flagOf = (name: string): FieldFlag | undefined => (review ? { isMissing: blocking.has(name), isFromSource: review.missing.has(name), evidence: review.evidence.get(name) ?? null } : undefined);
  /** 여러 칸이 한 줄인 자리(시작·종료, 체온·혈압)는 그중 하나라도 걸리면 표시합니다. */
  const flagOfAll = (names: readonly string[]): FieldFlag | undefined => {
    if (!review) return undefined;
    const evidence = names.flatMap((n) => review.evidence.get(n) ?? []);
    const missing = names.filter((n) => blocking.has(n));
    return { isMissing: missing.length > 0, isFromSource: missing.some((n) => review.missing.has(n)), evidence: evidence.length > 0 ? evidence.join(" / ") : null };
  };

  const errors = problemsByField(problems);
  const { common, typed } = visibleFields(fields, draft.serviceType);
  const isMissedCall = draft.serviceType === "PHONE" && draft.callResult === "MISSED";
  const alwaysRequired = new Set<string>(schema.rules.alwaysRequired);
  const unlessMissed = new Set<string>(schema.rules.requiredUnlessMissedCall);
  const memoRequired = draft.health === "ABNORMAL" || draft.specialNote === "PRESENT";
  /** 지금 값에서 필수인 칸(명세 04 F-VLOG-01). 검사는 저장 전 검사(contracts)가 하고, 여기서는 "선택" 표시만 정합니다. */
  const isRequired = (name: string) =>
    alwaysRequired.has(name) ||
    (unlessMissed.has(name) && !isMissedCall) ||
    (name === "mealCount" && draft.mealStatus === "CONFIRMED") ||
    (name === "callResult" && draft.serviceType === "PHONE") ||
    (name === "missedCallCount" && isMissedCall);
  /** 미수신이면 접어 두는 공통 항목: 필수가 풀리는 넷과 끼니 수(시안) */
  const foldedWhenMissed = (name: string) => unlessMissed.has(name) || name === "mealCount";
  const duration = durationMinutes(draft.startTime, draft.endTime);

  const set = (name: string, value: unknown) => {
    touched.current = true;
    setDraft((prev) => {
      const next = { ...prev, [name]: value };
      // 끼니 수는 식사 "확인"일 때만 보이므로, 다른 값으로 바꾸면 비웁니다(거름이면 서버와 같은 기본값 0).
      if (name === "mealStatus" && value !== "CONFIRMED") next.mealCount = null;
      return next;
    });
    setProblems((prev) => prev.filter((p) => p.field !== name && !(name === "health" || name === "specialNote" ? p.field === "memo" : false)));
  };

  /** 화면 위에서 아래 순서의 칸 이름(빠진 항목 중 가장 위로 옮기려고) */
  const screenOrder = (): string[] => {
    const typedNames = typed.map((f) => f.name);
    const commonNames = common.map((f) => f.name);
    const body = draft.serviceType === "PHONE" ? [...typedNames, ...commonNames] : [...commonNames, ...typedNames];
    return ["recipientId", "visitDate", "serviceType", "startTime", "endTime", ...body, "memo"];
  };

  const showProblems = (found: FormProblem[]) => {
    setProblems(found);
    const order = screenOrder();
    const rank = (field: string) => {
      const i = order.indexOf(field);
      return i === -1 ? order.length : i;
    };
    const first = [...found].sort((a, b) => rank(a.field) - rank(b.field))[0];
    // 접어 둔 공통 항목에 걸렸으면 펼쳐서 보입니다.
    if (first && isMissedCall && foldedWhenMissed(first.field)) setSkipOpen(true);
    scrollToField(first?.field);
  };

  const onSaved = (result: VisitLogSaveResponse | VisitLogDetail, resolution: DuplicateResolution | null) => {
    // 서버에 저장했으므로 임시 저장을 지웁니다(F-VLOG-06).
    autosave.finish();
    setDuplicateId(null);
    setDuplicateFailure(null);
    const message = review && resolution === null ? "확정했습니다." : saveMessage(resolution, !review && editing !== null);
    // 새로 입력해 저장하면 홈(`CW-010`)으로 갑니다(명세 05장 흐름 3). 고친 기록·추출 확인은 그 기록을 볼 수 있는 이 화면에 남깁니다.
    if (!review && editing === null) navigate(ROUTES.careWorkerHome, { state: { visitLogSaved: message } satisfies HomeLocationState });
    else setSaved({ visitLogId: result.visitLogId, message });
  };

  const closeDuplicate = () => {
    setDuplicateId(null);
    setDuplicateFailure(null);
  };

  const onError = (error: unknown) => {
    const message = error instanceof Error ? error.message : "저장하지 못했습니다. 다시 시도해 주세요.";
    const existingId = duplicateOf(error);
    if (existingId) {
      // 창이 열린 채 다시 409면 그 사이 기존 기록이 바뀐 것입니다. 새 기록 ID로 바꾸고 창 안에서 알립니다(이슈 #446).
      if (duplicateId !== null) setDuplicateFailure("기존 기록이 바뀌었습니다. 다시 골라 주세요.");
      setDuplicateId(existingId);
      return;
    }
    const serverProblems = problemsFromError(error);
    if (serverProblems) {
      // 창이 열려 있으면 창 안에도 알립니다. 창을 닫으면 칸별 사유가 보입니다.
      if (duplicateId !== null) setDuplicateFailure(`${message} 창을 닫고 표시된 칸을 고쳐 주세요.`);
      showProblems(serverProblems);
      return;
    }
    if (duplicateId !== null) {
      setDuplicateFailure(message);
      return;
    }
    setFailure(message);
  };

  const send = (resolution: DuplicateResolution | null) => {
    setFailure(null);
    setDuplicateFailure(null);
    // 본문은 저장 전 검사(`validateCreate`·`validateUpdate`)가 같은 contracts 스키마로 확인한 것입니다.
    if (review) {
      void confirmReviewed(resolution);
      return;
    }
    if (editing) {
      // 확인 전(`DRAFT`) 기록은 서버가 일자 변경을 받으므로(`visit-logs.service.ts` update) 일자도 보냅니다. 확정된 기록은 보내지 않습니다.
      const body = editing.status === "DRAFT" ? { ...updateBodyOf(schema, draft), visitDate: draft.visitDate } : updateBodyOf(schema, draft);
      update.mutate(body as VisitLogUpdateRequest, { onSuccess: (detail) => onSaved(detail, null), onError });
      return;
    }
    create.mutate(createBodyOf(schema, draft, recipientId, resolution) as VisitLogCreateRequest, {
      onSuccess: (result) => onSaved(result, result.duplicateResolution),
      onError,
    });
  };

  /** 고친 값을 먼저 저장하고(AI가 읽은 값은 서버에 따로 남음) 확인 완료를 부릅니다. 중복이면 `CW-021`에서 고른 값으로 다시 옵니다. */
  const confirmReviewed = async (resolution: DuplicateResolution | null) => {
    setConfirming(true);
    try {
      // 확인 전 기록은 일자도 고칠 수 있어, 수정 본문에서 빠지는 `visitDate`를 더해 보냅니다.
      // 고친 값이 없으면 저장을 건너뜁니다. 수정 API는 그 날짜 리포트가 승인되면 409라, 확정만 할 기록까지 막히지 않게 합니다.
      const bodyOf = (values: VisitLogDraft) => ({ ...updateBodyOf(schema, values), visitDate: values.visitDate });
      const body = bodyOf(draft);
      if (JSON.stringify(body) !== JSON.stringify(bodyOf(draftFromDetail(schema, editing!)))) await update.mutateAsync(body as VisitLogUpdateRequest);
      const result = await review!.confirm(resolution);
      onSaved(result, result.duplicateResolution);
    } catch (error) {
      onError(error);
    } finally {
      setConfirming(false);
    }
  };

  const save = () => {
    const found = editing ? validateUpdate(schema, draft, editing.status) : validateCreate(schema, draft, recipientId, today);
    if (found.length > 0) {
      showProblems(found);
      return;
    }
    send(null);
  };

  if (saved) {
    return (
      <>
        <Alert tone="success">{saved.message}</Alert>
        <Button block onClick={() => navigate(ROUTES.visitLog(saved.visitLogId), { replace: true })}>
          기록 보기
        </Button>
        <Button block variant="secondary" onClick={() => navigate(ROUTES.careWorkerHome)}>
          홈으로
        </Button>
      </>
    );
  }

  const fieldOf = (name: string) => fields.find((f) => f.name === name);

  /** 체온·혈압 한 줄 */
  const vitals = () => {
    const error = VITALS.map((n) => errors.get(n)).find(Boolean);
    return (
      <Question key="vitals" name="temperatureC" title="체온·혈압" required={false} error={error} flag={flagOfAll(VITALS)}>
        <div className="cn-vitals">
          {VITALS.filter((n) => fieldOf(n)).map((n) => {
            const def = fieldOf(n)!;
            const value = draft[n];
            return (
              <span key={n}>
                <input
                  inputMode={def.kind === "integer" ? "numeric" : "decimal"}
                  placeholder={VITAL_LABELS[n].placeholder}
                  aria-label={VITAL_LABELS[n].label}
                  aria-invalid={errors.has(n) || undefined}
                  value={value === null || value === undefined ? "" : String(value)}
                  onChange={(e) => set(n, parseInput(def.kind, e.target.value))}
                />
                {VITAL_LABELS[n].unit}
              </span>
            );
          })}
        </div>
      </Question>
    );
  };

  const field = (def: FormField, options: { required?: boolean } = {}) => {
    const name = def.name;
    if (VITALS.includes(name as (typeof VITALS)[number])) return name === "temperatureC" ? vitals() : null;
    if (name === "mealCount" && draft.mealStatus !== "CONFIRMED") return null;
    if (name === "missedCallCount" && draft.callResult !== "MISSED") return null;
    // 미수신이면 음성 이상은 알 수 없어 보이지 않습니다(시안). 값은 그대로 둡니다.
    if (name === "voiceAbnormality" && isMissedCall) return null;
    const required = options.required ?? isRequired(name);
    const error = errors.get(name);
    const shown = SHOWN_NAME[name];
    const value = draft[name];
    let input: ReactNode;
    if (def.kind === "choice" || def.kind === "boolean") {
      const current = value === null || value === undefined ? null : String(value);
      input = (
        <ChoiceButtons
          label={def.label}
          options={def.options}
          value={current}
          invalid={error ? "danger" : false}
          onChange={(next) => set(name, def.kind === "boolean" ? next === "true" : next)}
        />
      );
    } else if (STEPPERS[name]) {
      const step = STEPPERS[name];
      input = (
        <Stepper
          label={def.label}
          value={typeof value === "number" ? value : null}
          min={step.min}
          max={step.max}
          unit={step.unit}
          invalid={Boolean(error)}
          onChange={(n) => set(name, n)}
        />
      );
    } else {
      // 정의에 새로 생긴 숫자·글자 칸은 입력 칸으로 받습니다(정의만 따라 그림).
      const numeric = def.kind === "integer" || def.kind === "number";
      input = (
        <TextInput
          label={def.label}
          type={numeric ? "number" : "text"}
          inputMode={def.kind === "integer" ? "numeric" : def.kind === "number" ? "decimal" : undefined}
          step={def.kind === "number" ? "0.1" : undefined}
          value={value === null || value === undefined ? "" : String(value)}
          onChange={(e) => set(name, parseInput(def.kind, e.target.value))}
        />
      );
    }
    return (
      <Question key={name} name={name} title={shown?.name ?? def.label} hint={shown?.hint} required={required} error={error} flag={flagOf(name)}>
        {input}
      </Question>
    );
  };

  const recipientOptions = recipients.map((r) => ({ value: r.id, label: `${r.name} 님` }));
  if (editing && recipientId && !recipientOptions.some((o) => o.value === recipientId)) recipientOptions.push({ value: recipientId, label: "배정된 대상자" });
  const visitDate = typeof draft.visitDate === "string" ? draft.visitDate : null;
  const startTime = typeof draft.startTime === "string" && draft.startTime !== "" ? draft.startTime : null;
  const endTime = typeof draft.endTime === "string" && draft.endTime !== "" ? draft.endTime : null;
  const timeError = errors.get("startTime") ?? errors.get("endTime");
  const memo = typeof draft.memo === "string" ? draft.memo : "";
  const memoError = errors.get("memo");
  const missingCount = new Set(problems.map((p) => anchorOf(p.field))).size;
  const commonCard = draft.serviceType ? (
    <section className="cn-formcard" aria-label="공통 항목">
      <h2>공통 항목</h2>
      {isMissedCall ? (
        <p className="cn-skip">
          미수신이라 건강·식사·복약·정서는 비워 둡니다.{" "}
          <button type="button" className="cn-textbtn" aria-expanded={skipOpen} onClick={() => setSkipOpen(!skipOpen)}>
            {skipOpen ? "접기" : "그래도 입력"}
          </button>
        </p>
      ) : null}
      {common.filter((f) => !isMissedCall || skipOpen || !foldedWhenMissed(f.name) || review?.evidence.has(f.name)).map((f) => field(f))}
    </section>
  ) : null;
  const typedCard =
    typed.length > 0 ? (
      <section className="cn-formcard" aria-label={draft.serviceType === "PHONE" ? "전화 항목" : "방문 항목"}>
        <h2>{draft.serviceType === "PHONE" ? "전화" : "방문"}</h2>
        {typed.map((f) => field(f))}
      </section>
    ) : null;

  return (
    <>
      {autosave.offer ? (
        <Alert tone="info" title="작성 중이던 내용이 있습니다">
          <p>이 기기에 임시 저장한 내용으로 이어 쓸 수 있습니다.</p>
          <div className="flex flex-col gap-2">
            <Button block onClick={resumeDraft}>
              이어 쓰기
            </Button>
            <Button block variant="secondary" onClick={() => autosave.discard()}>
              지우고 새로 쓰기
            </Button>
          </div>
        </Alert>
      ) : null}
      <section className="cn-formcard" aria-label="대상자와 일자">
        <div id={fieldId("recipientId")} data-field="recipientId" className="cn-q">
          <div className="cn-pickrow">
            대상자
            <PickField
              label="대상자"
              value={recipientId}
              options={recipientOptions}
              search
              disabled={editing !== null}
              invalid={errors.has("recipientId")}
              onChange={(id) => {
                touched.current = true;
                setRecipientId(id);
                setProblems((prev) => prev.filter((p) => p.field !== "recipientId"));
              }}
            />
          </div>
          {errors.get("recipientId") ? <p className="cn-q-flag">{errors.get("recipientId")}</p> : null}
        </div>
        <div id={fieldId("visitDate")} data-field="visitDate" className={flagClass(flagOf("visitDate"))}>
          <div className="cn-pickrow">
            일자
            <PickField
              label="일자"
              value={visitDate}
              options={visitDateOptions(today, schema.rules.backdateDays, visitDate)}
              disabled={editing !== null && !review && editing.status !== "DRAFT"}
              invalid={errors.has("visitDate")}
              onChange={(d) => set("visitDate", d)}
            />
          </div>
          {errors.get("visitDate") ? <p className="cn-q-flag">{errors.get("visitDate")}</p> : null}
          <FlagMark flag={flagOf("visitDate")} />
          <Evidence flag={flagOf("visitDate")} />
          {editing && !review ? (
            editing.status === "DRAFT" ? (
              <p className="cn-skip">{`확인 전 기록은 일자를 바꿀 수 있습니다. 오늘부터 ${schema.rules.backdateDays}일 전까지 고를 수 있습니다.`}</p>
            ) : (
              <p className="cn-skip">확정된 기록은 일자를 바꿀 수 없습니다. 취소한 뒤 새로 입력해 주세요.</p>
            )
          ) : null}
        </div>
      </section>

      <section className="cn-formcard" aria-label="제공 형태와 시각">
        {fieldOf("serviceType") ? (
          <Question name="serviceType" title="제공 형태" required error={errors.get("serviceType")} flag={flagOf("serviceType")}>
            <ChoiceButtons
              label="제공 형태"
              size="large"
              columns={2}
              options={fieldOf("serviceType")!.options}
              value={typeof draft.serviceType === "string" ? draft.serviceType : null}
              invalid={errors.has("serviceType") ? "danger" : false}
              onChange={(v) => set("serviceType", v)}
            />
          </Question>
        ) : null}
        <Question name="startTime" title="시작·종료" required error={timeError} flag={flagOfAll(["startTime", "endTime"])}>
          {/* 확인 화면은 지금 시각을 누르는 "시작"·"종료" 대신 두 칸을 바로 고칩니다. */}
          {!startTime && !review ? (
            <div className={timeError ? "cn-timerow invalid" : "cn-timerow"}>
              <span className="cn-timerow-state">시작을 누르면 지금 시각이 기록됩니다</span>
              <button type="button" onClick={() => set("startTime", nowHhmmKst(new Date()))}>
                시작
              </button>
            </div>
          ) : !endTime && !review ? (
            <div className={timeError ? "cn-timerow invalid" : "cn-timerow"}>
              <input type="time" aria-label="시작 시각" value={startTime ?? ""} onChange={(e) => set("startTime", e.target.value === "" ? null : e.target.value)} />
              <RunningFor start={startTime ?? ""} />
              <button type="button" onClick={() => set("endTime", nowHhmmKst(new Date()))}>
                종료
              </button>
            </div>
          ) : (
            <div className={timeError ? "cn-timerow invalid" : "cn-timerow"}>
              <input type="time" aria-label="시작 시각" value={startTime ?? ""} onChange={(e) => set("startTime", e.target.value === "" ? null : e.target.value)} />
              <span>~</span>
              <input type="time" aria-label="종료 시각" value={endTime ?? ""} onChange={(e) => set("endTime", e.target.value === "" ? null : e.target.value)} />
              <span className="cn-timerow-state">{duration === null ? "" : `${duration}분`}</span>
            </div>
          )}
        </Question>
      </section>

      {/* 전화는 수신 여부를 먼저 고르게 전화 항목을 공통 항목 위에 둡니다(부록 B 336번). 방문은 공통 → 방문 */}
      {draft.serviceType === "PHONE" ? (
        <>
          {typedCard}
          {commonCard}
        </>
      ) : (
        <>
          {commonCard}
          {typedCard}
        </>
      )}

      {draft.serviceType ? (
        <section className="cn-formcard" aria-label="메모 작성">
          <div id={fieldId("memo")} data-field="memo" className={`${flagClass(flagOf("memo"))} cn-memo${memoError ? " invalid" : ""}`}>
            <p className="cn-q-name">
              메모
              <small>{memoRequired ? `필수 (${draft.health === "ABNORMAL" ? "건강 이상" : "특이사항 있음"})` : "선택"}</small>
              {memoError ? <span className="cn-q-flag">{memoError}</span> : <FlagMark flag={flagOf("memo")} />}
              {/* 남은 글자 수는 제목 줄 오른쪽(12/21 사용자 결정): 칸 아래에 두면 개인정보 안내와 한 줄에서 부딪힘 */}
              <span className="cn-memo-count" id={`${memoHintId}-count`}>{`${schema.rules.memoMaxLength - memo.length}자 남음`}</span>
            </p>
            <Evidence flag={flagOf("memo")} />
            <textarea
              aria-label="메모"
              aria-describedby={`${memoHintId} ${memoHintId}-count`}
              aria-invalid={memoError ? true : undefined}
              maxLength={schema.rules.memoMaxLength}
              placeholder="남길 내용을 적어 주세요"
              value={memo}
              onChange={(e) => set("memo", e.target.value === "" ? null : e.target.value)}
            />
            <div className="cn-memo-foot" id={memoHintId}>
              <span>주민등록번호·전화번호 같은 개인정보를 적지 마세요</span>
            </div>
          </div>
        </section>
      ) : null}

      {failure ? (
        <Alert tone="danger" title={review ? "확정하지 못했습니다" : "저장하지 못했습니다"}>
          {failure}
        </Alert>
      ) : null}

      {review ? (
        <>
          {review.extra}
          <ActionBar
            label="추출 결과"
            note={blocking.size > 0 ? `필수 항목이 비어 있어 확인 완료할 수 없습니다: ${[...blocking].map(fieldLabel).join(", ")}` : undefined}
          >
            <Button block disabled={busy || blocking.size > 0} onClick={save}>
              {busy ? "확정하는 중입니다" : "확인 완료"}
            </Button>
          </ActionBar>
        </>
      ) : (
        <ActionBar
          label="저장"
          note={
            missingCount > 0 ? (
              <>
                <b>{`빠진 항목 ${missingCount}개`}</b>가 있습니다
              </>
            ) : undefined
          }
        >
          <Button block disabled={busy} onClick={save}>
            {busy ? "저장하는 중입니다" : "저장"}
          </Button>
        </ActionBar>
      )}

      <DuplicateChoice
        open={duplicateId !== null}
        existingVisitLogId={duplicateId}
        incoming={{ fields: { ...draft }, source: review ? "PDF" : "FORM" }}
        recipientName={recipients.find((r) => r.id === recipientId)?.name ?? null}
        busy={busy}
        error={duplicateFailure}
        onChoose={(resolution) => send(resolution)}
        onClose={closeDuplicate}
      />
    </>
  );
}

/** "진행 중 · N분". 화면을 켜 둔 동안 30초마다 다시 계산해 분이 늘어납니다. */
function RunningFor({ start }: { start: string }) {
  const [now, setNow] = useState(() => nowHhmmKst(new Date()));
  useEffect(() => {
    const timer = window.setInterval(() => setNow(nowHhmmKst(new Date())), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="cn-timerow-state">
      <b>진행 중</b>
      {` · ${durationMinutes(start, now) ?? 0}분`}
    </span>
  );
}

