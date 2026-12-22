import { Badge, Button, Card, ForbiddenNotice, formatKstDateTime, ListState, Select, TextInput, type BadgeTone } from "@ai-care/ui";
import { AuditAction, Uuid, type AuditActorType, type AuditResult, type AuditTargetType } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import type { AuditLogFilter, AuditLogRow } from "../../api/audit.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";

// `AD-070` 감사 로그 (명세 02 F-ADM-03, 05장 9, 이슈 #192).
// 표(시각, 사용자, 동작, 대상, 결과)와 기간·사용자·동작 필터만 둡니다. 내보내기·수정·삭제는 두지 않습니다.
// 서버 응답에 모르는 칸이 더 와도(contracts는 `looseObject`) 표의 다섯 칸만 그립니다. `detail`은 보이지 않습니다.
// 기본 조회 기간은 명세에 없어 두지 않았습니다(필터를 비우면 전체, 최신순). PR 본문 [제안].

/** 동작 코드의 화면 이름. 명세 F-OPS-05 표의 말을 옮겼고, 분류를 앞에 붙입니다. 코드가 더해지면 타입 검사가 알려 줍니다. */
const ACTION_LABEL: Record<AuditAction, string> = {
  ACCOUNT_APPROVED: "계정 · 가입 승인",
  ACCOUNT_REJECTED: "계정 · 가입 반려",
  LOGIN_LOCKED: "계정 · 로그인 실패 잠금",
  PASSWORD_RESET: "계정 · 비밀번호 초기화",
  ACCOUNT_SUSPENDED: "계정 · 정지",
  ACCOUNT_RESUMED: "계정 · 정지 해제",
  BACKUP_CODE_ISSUED: "계정 · 백업 코드 발급",
  BACKUP_CODE_USED: "계정 · 백업 코드 사용",
  ABSENCE_SET: "계정 · 부재 설정",
  ABSENCE_CLEARED: "계정 · 부재 해제",
  RECIPIENT_CREATED: "대상자 · 등록",
  RECIPIENT_UPDATED: "대상자 · 수정",
  ASSIGNMENT_CHANGED: "대상자 · 배정 변경",
  GUARDIAN_LINKED: "대상자 · 보호자 연결",
  GUARDIAN_UNLINKED: "대상자 · 보호자 해제",
  RECIPIENT_ADDRESS_VIEWED: "대상자 · 상세 주소 조회",
  RECIPIENT_PHONE_REGISTERED: "대상자 · 대상자 폰 등록",
  RECIPIENT_PHONE_DISCONNECTED: "대상자 · 대상자 폰 연결 끊기",
  VISIT_LOG_EDITED: "대상자 · 안부확인 기록 수정",
  VISIT_LOG_CANCELLED: "대상자 · 안부확인 기록 취소",
  HELP_REQUEST_LIMITED: "대상자 · 도움 요청 상한 초과",
  DEVICE_REGISTRATION_CODE_ISSUED: "기기 · 등록 코드 발급",
  DEVICE_REGISTERED: "기기 · 등록",
  DEVICE_TOKEN_REVOKED: "기기 · 토큰 폐기",
  DEVICE_EVENT_TOO_OLD: "기기 · 너무 늦은 기록(보안 이벤트)",
  DEVICE_EVENT_MISMATCH: "기기 · 점수 불일치(보안 이벤트)",
  DEVICE_RECHECK_REJECTED: "기기 · 재확인 좌표 반복 거부(보안 이벤트)",
  INCIDENT_ACTION_RECORDED: "사건 · 조치",
  INCIDENT_RESULT_CLASSIFIED: "사건 · 결과 분류",
  EMERGENCY_CALL_REPORTED: "사건 · 119(모의) 신고",
  EMERGENCY_CALL_ADDRESS_DECRYPTED: "사건 · 자동 신고의 주소 복호화",
  INCIDENT_ADDRESS_VIEWED: "사건 · 주소 열람",
  INCIDENT_PHONE_VIEWED: "사건 · 전화번호 열람",
  INCIDENT_LIVE_VIEWED: "사건 · 실시간 열람",
  INCIDENT_LIVE_EXTENDED: "사건 · 실시간 열람 연장",
  CONTACT_VIEW_EXTENDED: "사건 · 조치 뒤 열람 연장",
  INCIDENT_STATE_CONFIRMED: "사건 · 상태 확인됨",
  REPORT_VIEWED: "보고서 · 열람",
  REPORT_EDITED: "보고서 · 수정",
  REPORT_APPROVED: "보고서 · 승인",
  REPORT_REJECTED: "보고서 · 반려",
  REPORT_DELIVERED: "보고서 · 전달",
  REPORT_RESENT: "보고서 · 재전송",
  REPORT_QUESTION_ASKED: "보고서 · 질문",
  ADMIN_REPORT_VIEWED: "관리자 · 보고서 열람",
  ADMIN_VISIT_LOG_VIEWED: "관리자 · 안부확인 열람",
  ADMIN_SETTINGS_VIEWED: "관리자 · 설정 조회",
  ADMIN_MOCK_FALL_TRIGGERED: "관리자 · 모의 낙상",
  ADMIN_LLM_MODEL_CHANGED: "관리자 · LLM 모델 별칭 변경",
  ADMIN_FALL_SENSITIVITY_CHANGED: "관리자 · 낙상 감지 민감도 변경",
  ADMIN_AGENCY_UPDATED: "관리자 · 기관 정보 수정",
};
/** 동작 코드의 화면 이름. contracts에 없는 코드(기록 쪽에 먼저 더해졌거나 옛 코드)는 `null`이고, 화면은 코드만 보입니다. */
function actionLabel(code: string): string | null {
  return Object.hasOwn(ACTION_LABEL, code) ? ACTION_LABEL[code as AuditAction] : null;
}
const ACTION_OPTIONS = AuditAction.options.map((value) => ({ value, label: ACTION_LABEL[value] }));
const ACTOR_LABEL: Record<AuditActorType, string> = { USER: "사용자", DEVICE: "기기", SYSTEM: "시스템" };
const TARGET_LABEL: Record<AuditTargetType, string> = { USER: "사용자", RECIPIENT: "대상자", DEVICE: "기기", INCIDENT: "사건", REPORT: "보고서", SETTINGS: "설정" };
const RESULT: Record<AuditResult, { label: string; tone: BadgeTone }> = {
  SUCCESS: { label: "성공", tone: "success" },
  FAILURE: { label: "실패", tone: "danger" },
};

/** 필터 입력칸의 값. 날짜는 `YYYY-MM-DD`(한국 시간의 하루)입니다. */
interface FilterForm {
  startDate: string;
  endDate: string;
  actorId: string;
  action: string;
}
const EMPTY_FORM: FilterForm = { startDate: "", endDate: "", actorId: "", action: "" };

type FormErrors = Partial<Record<"endDate" | "actorId", string>>;

/** 한국 시간 `YYYY-MM-DD`의 다음 날. */
function nextDay(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/** 입력칸 → 서버 필터. 시작일 00:00 이상, 종료일 다음 날 00:00 미만(종료일 하루를 넣음)입니다. */
function toFilter(form: FilterForm): { filter: AuditLogFilter; errors: FormErrors } {
  const errors: FormErrors = {};
  const filter: AuditLogFilter = {};
  if (form.startDate) filter.from = `${form.startDate}T00:00:00+09:00`;
  if (form.endDate) filter.to = `${nextDay(form.endDate)}T00:00:00+09:00`;
  if (form.startDate && form.endDate && form.endDate < form.startDate) errors.endDate = "종료일은 시작일과 같거나 뒤여야 합니다.";
  const actorId = form.actorId.trim();
  if (actorId) {
    if (Uuid.safeParse(actorId).success) filter.actorId = actorId.toLowerCase();
    else errors.actorId = "사용자 ID 형식이 맞지 않습니다.";
  }
  const action = AuditAction.safeParse(form.action);
  if (action.success) filter.action = action.data;
  return { filter, errors };
}

type ListLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "forbidden" }
  | { kind: "ready"; items: AuditLogRow[]; nextCursor: string | null; loadingMore: boolean; moreError: string | null };

function listErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 400) return "조회 조건을 확인해 주세요.";
  return "감사 로그를 불러오지 못했습니다.";
}

export function AuditLogs() {
  const { api } = useServices();
  const [form, setForm] = useState<FilterForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<FormErrors>({});
  const [applied, setApplied] = useState<AuditLogFilter>({});
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const navigate = useNavigate();

  // 늦게 온 목록 응답이 새 조건의 목록을 덮지 않게 합니다(#88 `AD-020`과 같은 방식).
  // `loadFirst`가 부를 때마다 세대를 1씩 올리고, 세대가 바뀐 뒤 도착한 응답("더 보기" 포함)은 버립니다.
  // 그래서 필터 칸은 새 조건인데 표는 옛 조건의 줄인 상태가 생기지 않습니다.
  const generation = useRef(0);

  const loadFirst = useCallback(
    async (filter: AuditLogFilter) => {
      const gen = ++generation.current;
      setList({ kind: "loading" });
      try {
        const page = await api.listAuditLogs(filter);
        if (gen !== generation.current) return;
        setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: null });
      } catch (error) {
        if (gen !== generation.current) return;
        setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error", message: listErrorMessage(error) });
      }
    },
    [api],
  );

  useEffect(() => {
    void loadFirst(applied);
  }, [loadFirst, applied]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const gen = generation.current;
    const cursor = list.nextCursor;
    setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: true, moreError: null } : latest));
    try {
      const page = await api.listAuditLogs(applied, cursor);
      if (gen !== generation.current) return;
      setList((latest) =>
        latest.kind === "ready" ? { ...latest, items: [...latest.items, ...page.items], nextCursor: page.nextCursor, loadingMore: false, moreError: null } : latest,
      );
    } catch (error) {
      if (gen !== generation.current) return;
      const message = listErrorMessage(error);
      setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: false, moreError: message } : latest));
    }
  }

  function apply(next: FilterForm) {
    const { filter, errors: found } = toFilter(next);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setApplied(filter);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    apply(form);
  }

  function reset() {
    setForm(EMPTY_FORM);
    setErrors({});
    setApplied({});
  }

  /** 표의 사용자 ID를 누르면 그 사용자로 거릅니다. */
  function filterByActor(actorId: string) {
    const next = { ...form, actorId };
    setForm(next);
    apply(next);
  }

  const set = (key: keyof FilterForm) => (value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">감사 로그</h1>
      <Card title="조회 조건" titleAs="h2">
        <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label="감사 로그 조회 조건">
          <div className="flex flex-wrap gap-4">
            <TextInput label="시작일" type="date" value={form.startDate} onChange={(e) => set("startDate")(e.target.value)} />
            <TextInput label="종료일" type="date" value={form.endDate} onChange={(e) => set("endDate")(e.target.value)} error={errors.endDate} />
            <TextInput
              label="사용자 ID"
              value={form.actorId}
              onChange={(e) => set("actorId")(e.target.value)}
              error={errors.actorId}
              hint="표의 사용자 ID를 누르면 그 사용자만 봅니다."
            />
            <Select label="동작" options={ACTION_OPTIONS} placeholder="전체" value={form.action} onChange={(e) => set("action")(e.target.value)} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="medium">
              조회
            </Button>
            <Button type="button" variant="secondary" size="medium" onClick={reset}>
              조건 지우기
            </Button>
          </div>
        </form>
      </Card>
      <Card title="감사 로그 목록" titleAs="h2">
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage={list.message} onRetry={() => void loadFirst(applied)} /> : null}
        {list.kind === "forbidden" ? <ForbiddenNotice onHome={() => navigate(ROUTES.overview)}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {list.kind === "ready" && list.items.length === 0 ? <ListState state="empty" emptyMessage="조건에 맞는 감사 로그가 없습니다." /> : null}
        {list.kind === "ready" && list.items.length > 0 ? (
          <div className="flex flex-col gap-4">
            <table className="w-full text-left">
              <caption className="sr-only">감사 로그 목록 (최신순)</caption>
              <thead className="border-b border-border text-meta text-fg-subtle">
                <tr>
                  <th scope="col" className="py-2 pr-4">시각</th>
                  <th scope="col" className="py-2 pr-4">사용자</th>
                  <th scope="col" className="py-2 pr-4">동작</th>
                  <th scope="col" className="py-2 pr-4">대상</th>
                  <th scope="col" className="py-2">결과</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((row) => (
                  <tr key={row.id} className="border-b border-divider">
                    <td className="py-2 pr-4">{formatKstDateTime(row.occurredAt)}</td>
                    <td className="py-2 pr-4">
                      <span className="block text-meta text-fg-subtle">{ACTOR_LABEL[row.actorType]}</span>
                      {row.actorType === "USER" && row.actorId ? (
                        <Button type="button" variant="tertiary" size="xsmall" onClick={() => filterByActor(row.actorId as string)} aria-label={`사용자 ${row.actorId}로 거르기`}>
                          {row.actorId}
                        </Button>
                      ) : (
                        <span className="break-all">{row.actorId ?? "-"}</span>
                      )}
                    </td>
                    <td className="py-2 pr-4">
                      <span className="block">{actionLabel(row.action) ?? "알 수 없는 동작"}</span>
                      {actionLabel(row.action) === null ? <span className="block text-meta text-fg-subtle">{row.action}</span> : null}
                    </td>
                    <td className="py-2 pr-4">
                      <span className="block text-meta text-fg-subtle">{row.targetType ? TARGET_LABEL[row.targetType] : "-"}</span>
                      <span className="break-all">{row.targetId ?? "-"}</span>
                    </td>
                    <td className="py-2">
                      <Badge tone={RESULT[row.result].tone}>{RESULT[row.result].label}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.moreError ? <ListState state="error" errorMessage={list.moreError} onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
    </>
  );
}
