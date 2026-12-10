import type { ReapplicationRequest, StaffSignupRequest } from "@ai-care/contracts";
import { Alert, Button, Checkbox, ChoiceChips, PasswordInput, Select, TextInput } from "@ai-care/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { TermsDialog } from "../../pages/CM-022_Terms/index.js";
import { useServices } from "../../session/SessionProvider.js";
import {
  PASSWORD_RULE,
  STAFF_ROLE_OPTIONS,
  serverErrorOf,
  validateSignupForm,
  type FieldErrors,
  type SignupField,
  type SignupFormValues,
  type SignupMode,
} from "./form.js";

/** 가입 화면의 기관 목록 쿼리 키. 로그인 전 화면이라 계정마다 다르지 않습니다. */
export const AGENCY_OPTIONS_KEY = ["agencies", "options"] as const;

export function useAgencyOptions() {
  const { api } = useServices();
  return useQuery({ queryKey: AGENCY_OPTIONS_KEY, queryFn: () => api.auth.listAgencyOptions(), staleTime: 5 * 60_000 });
}

export type SignupSubmit =
  | { mode: "signup"; body: StaffSignupRequest; loginId: string; password: string }
  | { mode: "reapply"; body: ReapplicationRequest };

export interface SignupFormProps {
  mode: SignupMode;
  initial: SignupFormValues;
  submitLabel: string;
  busyLabel: string;
  /** 서버에 보냅니다. 서버 오류는 던지면 이 폼이 항목 옆이나 폼 위에 보입니다. */
  onSubmit: (submit: SignupSubmit) => Promise<void>;
  /** 재신청에서 "취소" */
  onCancel?: () => void;
  /** 전화번호 입력란 아래 도움말(재신청: 다시 입력하라는 안내) */
  phoneHint?: string;
}

/**
 * 담당자 가입(`CM-020`)과 재신청(`CM-030` "다시 신청")이 함께 쓰는 입력 폼.
 * 재신청은 로그인 ID와 비밀번호를 바꾸지 않으므로 그 칸을 두지 않습니다(`ReapplicationRequest`).
 * 입력값은 이 컴포넌트 상태에만 두고 저장소·로그에 남기지 않습니다.
 */
export function SignupForm({ mode, initial, submitLabel, busyLabel, onSubmit, onCancel, phoneHint }: SignupFormProps) {
  const agencies = useAgencyOptions();
  const [values, setValues] = useState<SignupFormValues>(initial);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);

  function set<K extends SignupField>(field: K, value: SignupFormValues[K]) {
    setValues((prev) => ({ ...prev, [field]: value }));
    // 고친 칸의 오류는 지웁니다. 서버가 준 "이미 사용 중" 같은 오류도 값을 바꾸면 다시 확인해야 합니다.
    setErrors((prev) => {
      if (prev[field] === undefined) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setNotice(null);
    const result = validateSignupForm(values, mode);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirstError(result.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      if (result.signup) await onSubmit({ mode: "signup", body: result.signup, loginId: result.signup.loginId, password: result.signup.password });
      else await onSubmit({ mode: "reapply", body: result.reapply });
    } catch (error) {
      const { fields, message } = serverErrorOf(error);
      setErrors(fields);
      setNotice(message);
      focusFirstError(fields);
    } finally {
      setBusy(false);
    }
  }

  const agencyOptions = (agencies.data ?? []).map((a) => ({ value: a.id, label: a.name }));
  const agencyLoadFailed = agencies.isError;

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-busy={busy}>
      <Alert tone="info">가입 후 관리자 승인이 필요합니다.</Alert>
      {notice ? <Alert tone="danger">{notice}</Alert> : null}
      <TextInput
        id="signup-name"
        label="이름"
        value={values.name}
        onChange={(e) => set("name", e.target.value)}
        autoComplete="name"
        error={errors.name}
      />
      {mode === "signup" ? (
        <>
          <TextInput
            id="signup-loginId"
            label="로그인 ID"
            hint="이메일 형식으로 입력합니다. 메일 인증은 하지 않습니다."
            type="email"
            value={values.loginId}
            onChange={(e) => set("loginId", e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            error={errors.loginId}
          />
          <PasswordInput
            id="signup-password"
            label="비밀번호"
            hint={PASSWORD_RULE}
            value={values.password}
            onChange={(e) => set("password", e.target.value)}
            autoComplete="new-password"
            error={errors.password}
          />
          <PasswordInput
            id="signup-passwordConfirm"
            label="비밀번호 확인"
            value={values.passwordConfirm}
            onChange={(e) => set("passwordConfirm", e.target.value)}
            autoComplete="new-password"
            error={errors.passwordConfirm}
          />
        </>
      ) : null}
      <TextInput
        id="signup-phone"
        label="전화번호"
        type="tel"
        inputMode="tel"
        hint={phoneHint}
        value={values.phone}
        onChange={(e) => set("phone", e.target.value)}
        autoComplete="tel"
        error={errors.phone}
      />
      <div id="signup-role" className="flex flex-col gap-1">
        <ChoiceChips
          label="신청 역할"
          options={STAFF_ROLE_OPTIONS}
          value={values.role}
          onChange={(role) => set("role", role)}
          error={errors.role}
        />
        <p className="text-meta text-fg-subtle">관리자가 승인할 때 역할을 확정합니다.</p>
      </div>
      <Select
        id="signup-agencyId"
        label="소속 기관"
        options={agencyOptions}
        placeholder={agencies.isPending ? "기관 목록을 불러오는 중" : "소속 기관을 고르세요"}
        value={values.agencyId}
        onChange={(e) => set("agencyId", e.target.value)}
        disabled={agencies.isPending || agencyLoadFailed}
        error={agencyLoadFailed ? "기관 목록을 불러오지 못했습니다." : errors.agencyId}
      />
      {agencyLoadFailed ? (
        <Button variant="secondary" size="medium" onClick={() => void agencies.refetch()}>
          기관 목록 다시 불러오기
        </Button>
      ) : null}
      {/* KRDS는 `legend`를 화면에서 숨기므로 보이는 제목을 두고 묶음 이름으로 잇습니다. */}
      <div role="group" aria-labelledby="signup-agreements-title" className="flex flex-col gap-2">
        <p id="signup-agreements-title" className="font-bold text-fg-strong">
          약관 동의(필수)
        </p>
        <Checkbox
          id="signup-isTermsAgreed"
          label="서비스 이용 약관에 동의합니다."
          checked={values.isTermsAgreed}
          onChange={(e) => set("isTermsAgreed", e.target.checked)}
          error={errors.isTermsAgreed}
        />
        <Checkbox
          id="signup-isPrivacyAgreed"
          label="개인정보 수집·이용에 동의합니다."
          checked={values.isPrivacyAgreed}
          onChange={(e) => set("isPrivacyAgreed", e.target.checked)}
          error={errors.isPrivacyAgreed}
        />
        <Button variant="tertiary" size="medium" onClick={() => setTermsOpen(true)}>
          내용 보기
        </Button>
      </div>
      <Button type="submit" block disabled={busy}>
        {busy ? busyLabel : submitLabel}
      </Button>
      {onCancel ? (
        <Button variant="secondary" block onClick={onCancel} disabled={busy}>
          취소
        </Button>
      ) : null}
      <TermsDialog
        open={termsOpen}
        onClose={() => setTermsOpen(false)}
        onAgree={() => {
          set("isTermsAgreed", true);
          set("isPrivacyAgreed", true);
        }}
      />
    </form>
  );
}

const FIELD_ORDER: readonly SignupField[] = [
  "name",
  "loginId",
  "password",
  "passwordConfirm",
  "phone",
  "role",
  "agencyId",
  "isTermsAgreed",
  "isPrivacyAgreed",
];

/** 오류가 난 첫 칸으로 초점을 옮깁니다(글자를 키운 좁은 화면에서 오류가 화면 밖에 있을 수 있음). */
function focusFirstError(errors: FieldErrors) {
  const first = FIELD_ORDER.find((f) => errors[f] !== undefined);
  if (!first) return;
  const el = document.getElementById(`signup-${first}`);
  const target = el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el : el?.querySelector<HTMLElement>("input");
  target?.focus();
}
