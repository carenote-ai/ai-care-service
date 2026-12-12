import type {
  DashboardItem,
  DuplicateResolution,
  VisitLogCreateRequest,
  VisitLogDetail,
  VisitLogSaveResponse,
  VisitLogSchemaResponse,
  VisitLogUpdateRequest,
} from "@ai-care/contracts";
import { Alert, Button, Card, ChoiceChips, ForbiddenNotice, ListState, TextArea, TextInput } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import {
  createBodyOf,
  daysBeforeKst,
  draftFromDetail,
  duplicateOf,
  durationMinutes,
  emptyDraft,
  formFieldsOf,
  nowHhmmKst,
  parseInput,
  problemLabels,
  problemsByField,
  problemsFromError,
  todayKst,
  updateBodyOf,
  validateCreate,
  validateUpdate,
  visibleFields,
  type FormField,
  type FormProblem,
  type VisitLogDraft,
} from "../../features/visitLog/form.js";
import { fieldLabel } from "../../features/visitLog/labels.js";
import { useCreateVisitLog, useUpdateVisitLog, useVisitLog, useVisitLogSchema } from "../../features/visitLog/queries.js";
import { ROUTES } from "../../routes.js";
import { DuplicateChoice } from "../CW-021_DuplicateChoice/index.js";

const fieldId = (name: string) => `vlog-field-${name}`;

/** 빠진 항목으로 화면을 옮깁니다(명세 05장 `CW-020` 7). */
function scrollToField(name: string | undefined) {
  if (!name) return;
  const el = document.getElementById(fieldId(name));
  el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
}

function FieldInput({
  field,
  value,
  required,
  error,
  onChange,
}: {
  field: FormField;
  value: unknown;
  required: boolean;
  error: string | undefined;
  onChange: (value: unknown) => void;
}) {
  const label = required ? `${field.label} (필수)` : field.label;
  if (field.kind === "choice" || field.kind === "boolean") {
    const current = value === null || value === undefined ? null : String(value);
    return (
      <ChoiceChips
        label={label}
        options={field.options}
        value={current}
        error={error}
        onChange={(next) => onChange(field.kind === "boolean" ? next === "true" : next)}
      />
    );
  }
  const numeric = field.kind === "integer" || field.kind === "number";
  return (
    <TextInput
      label={label}
      type={numeric ? "number" : "text"}
      inputMode={field.kind === "integer" ? "numeric" : field.kind === "number" ? "decimal" : undefined}
      step={field.kind === "number" ? "0.1" : undefined}
      value={value === null || value === undefined ? "" : String(value)}
      error={error}
      onChange={(e) => onChange(parseInput(field.kind, e.target.value))}
    />
  );
}

interface FormProps {
  schema: VisitLogSchemaResponse;
  recipients: DashboardItem[];
  initialRecipientId: string | null;
  /** 수정 모드면 저장된 기록 */
  editing: VisitLogDetail | null;
}

function saveMessage(resolution: DuplicateResolution | null, editing: boolean): string {
  if (editing) return "고친 내용을 저장했습니다.";
  if (resolution === "KEEP_EXISTING") return "기존 기록을 유지했습니다. 새 기록은 저장하지 않았습니다.";
  if (resolution === "REPLACE") return "새 기록으로 교체했습니다. 기존 기록은 지우지 않고 '교체됨'으로 남았습니다.";
  if (resolution === "KEEP_BOTH") return "두 기록을 모두 저장했습니다.";
  return "저장했습니다.";
}

function VisitLogForm({ schema, recipients, initialRecipientId, editing }: FormProps) {
  const navigate = useNavigate();
  const today = todayKst(new Date());
  const fields = useMemo(() => formFieldsOf(schema), [schema]);
  const [draft, setDraft] = useState<VisitLogDraft>(() => (editing ? draftFromDetail(schema, editing) : emptyDraft(schema, today)));
  const [recipientId, setRecipientId] = useState<string | null>(editing?.recipientId ?? initialRecipientId);
  const [problems, setProblems] = useState<FormProblem[]>([]);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ visitLogId: string; message: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** 중복 선택 창(`CW-021`)이 열린 채로 다시 보낸 요청의 실패. 폼 아래 오류는 창 뒤에 가려지므로 창 안에 보입니다(이슈 #400). */
  const [duplicateFailure, setDuplicateFailure] = useState<string | null>(null);
  const create = useCreateVisitLog();
  const update = useUpdateVisitLog(editing?.visitLogId ?? "");
  const busy = create.isPending || update.isPending;

  const errors = problemsByField(problems);
  const { common, typed } = visibleFields(fields, draft.serviceType);
  const isMissedCall = draft.serviceType === "PHONE" && draft.callResult === "MISSED";
  const alwaysRequired = new Set<string>(schema.rules.alwaysRequired);
  const unlessMissed = new Set<string>(schema.rules.requiredUnlessMissedCall);
  const isRequired = (name: string) => alwaysRequired.has(name) || (unlessMissed.has(name) && !isMissedCall);
  const fieldOf = (name: string) => fields.find((f) => f.name === name);
  const duration = durationMinutes(draft.startTime, draft.endTime);

  const set = (name: string, value: unknown) => {
    setDraft((prev) => ({ ...prev, [name]: value }));
    setProblems((prev) => prev.filter((p) => p.field !== name));
  };

  const showProblems = (found: FormProblem[]) => {
    setProblems(found);
    scrollToField(found[0]?.field);
  };

  const onSaved = (result: VisitLogSaveResponse | VisitLogDetail, resolution: DuplicateResolution | null) => {
    setDuplicateId(null);
    setDuplicateFailure(null);
    setSaved({ visitLogId: result.visitLogId, message: saveMessage(resolution, editing !== null) });
  };

  const closeDuplicate = () => {
    setDuplicateId(null);
    setDuplicateFailure(null);
  };

  const onError = (error: unknown) => {
    const message = error instanceof Error ? error.message : "저장하지 못했습니다. 다시 시도해 주세요.";
    const existingId = duplicateOf(error);
    if (existingId) {
      setDuplicateId(existingId);
      return;
    }
    const serverProblems = problemsFromError(error);
    if (serverProblems) {
      // 창이 열려 있으면 창 안에도 알립니다. 창을 닫으면 칸별 사유가 보입니다.
      if (duplicateId !== null) setDuplicateFailure(message);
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
    if (editing) {
      update.mutate(updateBodyOf(schema, draft) as VisitLogUpdateRequest, { onSuccess: (detail) => onSaved(detail, null), onError });
      return;
    }
    create.mutate(createBodyOf(schema, draft, recipientId, resolution) as VisitLogCreateRequest, {
      onSuccess: (result) => onSaved(result, result.duplicateResolution),
      onError,
    });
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
        <Button block onClick={() => navigate(ROUTES.visitLog(saved.visitLogId))}>
          기록 보기
        </Button>
        <Button block variant="secondary" onClick={() => navigate(ROUTES.careWorkerHome)}>
          홈으로
        </Button>
      </>
    );
  }

  const field = (name: string) => {
    const def = fieldOf(name);
    if (!def) return null;
    return (
      <div key={name} id={fieldId(name)} data-field={name}>
        <FieldInput field={def} value={draft[name]} required={isRequired(name)} error={errors.get(name)} onChange={(v) => set(name, v)} />
      </div>
    );
  };
  const recipientName = recipients.find((r) => r.id === recipientId)?.name;

  return (
    <>
      {/* 카드 제목·단계 표시·입력 안내는 이슈 471. 단계 번호는 형태별 카드가 숨어도 고정(명세 05장 CW-020 표의 순서). */}
      <section aria-label="입력 안내">
        <Alert tone="info">
          <p>(필수)가 붙은 항목은 꼭 입력해 주세요.</p>
          <p>확인한 직후, 기억이 생생할 때 기록해 주세요.</p>
        </Alert>
      </section>

      <Card title="누구를, 언제 확인했나요" aside="1 / 기본 정보">
        <div id={fieldId("recipientId")} data-field="recipientId">
          {editing ? (
            <p className="font-bold text-fg-strong">{recipientName ?? "배정된 대상자"}</p>
          ) : (
            <ChoiceChips
              label="대상자 (필수)"
              options={recipients.map((r) => ({ value: r.id, label: r.name }))}
              value={recipientId}
              error={errors.get("recipientId")}
              onChange={(id) => {
                setRecipientId(id);
                setProblems((prev) => prev.filter((p) => p.field !== "recipientId"));
              }}
            />
          )}
        </div>
        <div id={fieldId("visitDate")} data-field="visitDate">
          <TextInput
            label={`${fieldLabel("visitDate")} (필수)`}
            type="date"
            min={daysBeforeKst(today, schema.rules.backdateDays)}
            max={today}
            value={typeof draft.visitDate === "string" ? draft.visitDate : ""}
            disabled={editing !== null}
            hint={editing ? "확정된 기록은 일자를 바꿀 수 없습니다. 취소한 뒤 새로 입력해 주세요." : `오늘부터 ${schema.rules.backdateDays}일 전까지 입력할 수 있습니다.`}
            error={errors.get("visitDate")}
            onChange={(e) => set("visitDate", e.target.value === "" ? null : e.target.value)}
          />
        </div>
      </Card>

      <Card title="어떤 방식으로 확인했나요" aside="2 / 확인 방식">{field("serviceType")}</Card>

      <Card title="확인한 시간을 기록해 주세요" aside="3 / 시간">
        <div className="flex flex-col gap-3">
          <div id={fieldId("startTime")} data-field="startTime" className="flex items-end gap-2">
            <Button variant="secondary" size="medium" onClick={() => set("startTime", nowHhmmKst(new Date()))}>
              시작
            </Button>
            <TextInput
              label={`${fieldLabel("startTime")} (필수)`}
              type="time"
              value={typeof draft.startTime === "string" ? draft.startTime : ""}
              error={errors.get("startTime")}
              onChange={(e) => set("startTime", e.target.value === "" ? null : e.target.value)}
            />
          </div>
          {draft.startTime && !draft.endTime ? <Alert tone="info">진행 중입니다. 끝나면 "종료"를 눌러 주세요.</Alert> : null}
          <div id={fieldId("endTime")} data-field="endTime" className="flex items-end gap-2">
            <Button variant="secondary" size="medium" onClick={() => set("endTime", nowHhmmKst(new Date()))}>
              종료
            </Button>
            <TextInput
              label={`${fieldLabel("endTime")} (필수)`}
              type="time"
              value={typeof draft.endTime === "string" ? draft.endTime : ""}
              error={errors.get("endTime")}
              onChange={(e) => set("endTime", e.target.value === "" ? null : e.target.value)}
            />
          </div>
          {duration !== null ? <p className="text-meta text-fg-subtle">{`소요 시간 ${duration}분`}</p> : null}
        </div>
      </Card>

      <Card title="오늘의 상태를 확인해 주세요" aside="4 / 건강·생활">
        {isMissedCall ? <Alert tone="info">전화를 받지 않았으면 건강·식사·복약·정서는 비워 둘 수 있습니다.</Alert> : null}
        <div className="flex flex-col gap-3">{common.map((f) => field(f.name))}</div>
      </Card>

      {typed.length > 0 ? (
        <Card title={draft.serviceType === "PHONE" ? "통화 내용을 확인해 주세요" : "방문 내용을 확인해 주세요"} aside="5 / 추가 확인">
          <div className="flex flex-col gap-3">{typed.map((f) => field(f.name))}</div>
        </Card>
      ) : null}

      <Card title="덧붙일 내용이 있나요" aside="6 / 선택">
        <div id={fieldId("memo")} data-field="memo">
          <TextArea
            label={fieldLabel("memo")}
            value={typeof draft.memo === "string" ? draft.memo : ""}
            maxLength={schema.rules.memoMaxLength}
            hint="주민등록번호·전화번호 같은 개인정보를 적지 마세요."
            error={errors.get("memo")}
            onChange={(text) => set("memo", text === "" ? null : text)}
          />
        </div>
      </Card>

      {problems.length > 0 ? <Alert tone="danger">{`확인할 항목: ${problemLabels(problems).join(", ")}`}</Alert> : null}
      {failure ? (
        <Alert tone="danger" title="저장하지 못했습니다">
          {failure}
        </Alert>
      ) : null}

      {/* 명세는 하단 고정이지만, 아래 메뉴 탭이 있는 화면에서 `ActionBar`(sticky)가 탭에 가려져 폼 끝에 둡니다(PR 본문 "확인이 필요한 점"). */}
      <Button block disabled={busy} onClick={save}>
        {busy ? "저장하는 중입니다" : "저장"}
      </Button>

      <DuplicateChoice
        open={duplicateId !== null}
        existingVisitLogId={duplicateId}
        incoming={{ fields: { ...draft }, source: "FORM" }}
        busy={busy}
        error={duplicateFailure}
        onChoose={(resolution) => send(resolution)}
        onClose={closeDuplicate}
      />
    </>
  );
}

/**
 * CW-020 안부확인 입력 (명세 05장 `CW-020`, 04 F-VLOG-02). 새 기록(`/cw/visit-logs/new?recipientId=`)과 수정(`/cw/visit-logs/{id}/edit`)을 함께 합니다.
 * 칸은 `GET /visit-log-schema`로 받은 정의로 그리고, 저장 전 검사는 서버와 같은 contracts 함수로 합니다.
 */
export function VisitLogEntry() {
  const navigate = useNavigate();
  const { visitLogId } = useParams<{ visitLogId: string }>();
  const [search] = useSearchParams();
  const schema = useVisitLogSchema();
  const recipients = useRecipientDashboard();
  const editing = useVisitLog(visitLogId ?? null);
  const isEdit = visitLogId !== undefined;
  const title = isEdit ? "안부확인 수정" : "안부확인 입력";
  const back = () => (isEdit ? navigate(ROUTES.visitLog(visitLogId)) : navigate(ROUTES.careWorkerHome));
  const pending = schema.isPending || recipients.isPending || (isEdit && editing.isPending);
  const error = schema.error ?? recipients.error ?? (isEdit ? editing.error : null);

  return (
    <AppShell title={title} onBack={back}>
      {pending ? (
        <ListState state="loading" />
      ) : error && isForbidden(error) ? (
        <ForbiddenNotice onHome={() => navigate(ROUTES.careWorkerHome)} />
      ) : error || !schema.data || !recipients.data ? (
        <ListState
          state="error"
          onRetry={() => {
            void schema.refetch();
            void recipients.refetch();
            if (isEdit) void editing.refetch();
          }}
        />
      ) : isEdit && editing.data && !editing.data.myPermissions.canEdit ? (
        <Alert tone="warning">이 기록은 고칠 수 없습니다. 작성자만, 그 날짜의 일일 리포트가 승인되기 전까지 고칠 수 있습니다.</Alert>
      ) : recipients.data.length === 0 ? (
        <ListState state="empty" emptyMessage="배정된 대상자가 없습니다. 관리자에게 문의하세요." />
      ) : (
        <VisitLogForm
          key={editing.data?.visitLogId ?? "new"}
          schema={schema.data}
          recipients={recipients.data}
          initialRecipientId={search.get("recipientId")}
          editing={isEdit ? (editing.data ?? null) : null}
        />
      )}
    </AppShell>
  );
}
