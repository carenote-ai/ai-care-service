import type { GuardianSignupRequest } from "@ai-care/contracts";
import { Alert, Button, Checkbox, PasswordInput, TextInput } from "@ai-care/ui";
import { useEffect, useState, type FormEvent } from "react";
import { TermsDialog } from "../../pages/CM-022_Terms/index.js";
import { PASSWORD_RULE } from "./form.js";
import {
  EMPTY_GUARDIAN_FORM,
  GUARDIAN_FIELD_ORDER,
  guardianServerErrorOf,
  inviteCodeErrorOf,
  validateGuardianForm,
  type GuardianField,
  type GuardianFieldErrors,
  type GuardianFormValues,
} from "./guardianForm.js";

export interface GuardianSignupFormProps {
  /** 1 = 초대 코드, 2 = 나머지 정보. 화면의 뒤로 가기도 단계를 바꾸므로 부르는 쪽이 들고 있습니다. */
  step: 1 | 2;
  onStep: (step: 1 | 2) => void;
  /** 서버에 보냅니다. 서버 오류는 던지면 이 폼이 항목 옆이나 폼 위에 보입니다. */
  onSubmit: (body: GuardianSignupRequest) => Promise<void>;
}

/**
 * 보호자 가입 폼(`CM-021`). 1단계는 초대 코드, 2단계는 나머지입니다. 코드는 제출할 때 서버가 한 번에 검사하고,
 * 쓸 수 없는 코드면 1단계로 돌아가 코드 칸에 사유를 보입니다(다른 입력값은 그대로 둠).
 * 입력값은 이 컴포넌트 상태에만 두고 저장소·로그에 남기지 않습니다.
 */
export function GuardianSignupForm({ step, onStep, onSubmit }: GuardianSignupFormProps) {
  const [values, setValues] = useState<GuardianFormValues>(EMPTY_GUARDIAN_FORM);
  const [errors, setErrors] = useState<GuardianFieldErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  /** 다음에 그린 뒤 초점을 옮길 칸. 단계가 바뀌면 칸이 그려진 다음에야 초점을 줄 수 있습니다. */
  const [focus, setFocus] = useState<{ field: GuardianField } | null>(null);

  useEffect(() => {
    if (focus) document.getElementById(`guardian-${focus.field}`)?.focus();
  }, [focus]);

  function set<K extends GuardianField>(field: K, value: GuardianFormValues[K]) {
    setValues((prev) => ({ ...prev, [field]: value }));
    // 고친 칸의 오류는 지웁니다.
    setErrors((prev) => ({ ...prev, [field]: undefined }));
  }

  function showErrors(next: GuardianFieldErrors) {
    setErrors(next);
    const first = GUARDIAN_FIELD_ORDER.find((f) => next[f] !== undefined);
    if (!first) return;
    onStep(first === "inviteCode" ? 1 : 2);
    setFocus({ field: first });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setNotice(null);
    if (step === 1) {
      const inviteCode = inviteCodeErrorOf(values.inviteCode);
      if (inviteCode) return showErrors({ inviteCode });
      setErrors({});
      onStep(2);
      setFocus({ field: "name" });
      return;
    }
    const result = validateGuardianForm(values);
    if (!result.ok) return showErrors(result.errors);
    setErrors({});
    setBusy(true);
    try {
      await onSubmit(result.body);
    } catch (error) {
      const { fields, message } = guardianServerErrorOf(error);
      setNotice(message);
      showErrors(fields);
    } finally {
      setBusy(false);
    }
  }

  /** 글자 입력 칸이 함께 쓰는 속성 */
  const text = (field: Exclude<GuardianField, "isTermsAgreed" | "isPrivacyAgreed">) => ({
    id: `guardian-${field}`,
    value: values[field],
    onChange: (e: { target: { value: string } }) => set(field, e.target.value),
    error: errors[field],
  });

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-busy={busy}>
      <p className="text-meta text-fg-subtle">{step === 1 ? "1단계(전체 2단계): 초대 코드" : "2단계(전체 2단계): 가입 정보"}</p>
      {notice ? <Alert tone="danger">{notice}</Alert> : null}
      {step === 1 ? (
        <>
          <TextInput
            {...text("inviteCode")}
            label="초대 코드"
            hint="관리자에게 받은 코드를 입력합니다. 예: ABCD-EFGH-JKMN"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
          />
          <Button type="submit" block>
            다음
          </Button>
        </>
      ) : (
        <>
          <TextInput {...text("name")} label="이름" autoComplete="name" />
          <TextInput
            {...text("loginId")}
            label="로그인 ID"
            hint="이메일 형식으로 입력합니다. 메일 인증은 하지 않습니다."
            type="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
          <PasswordInput {...text("password")} label="비밀번호" hint={PASSWORD_RULE} autoComplete="new-password" />
          <PasswordInput {...text("passwordConfirm")} label="비밀번호 확인" autoComplete="new-password" />
          <TextInput {...text("phone")} label="전화번호" type="tel" inputMode="tel" autoComplete="tel" />
          <TextInput {...text("relationship")} label="어르신과의 관계" hint="예: 자녀, 배우자" maxLength={50} autoComplete="off" />
          {/* KRDS는 `legend`를 화면에서 숨기므로 보이는 제목을 두고 묶음 이름으로 잇습니다. */}
          <div role="group" aria-labelledby="guardian-agreements-title" className="flex flex-col gap-2">
            <p id="guardian-agreements-title" className="font-bold text-fg-strong">
              약관 동의(필수)
            </p>
            <Checkbox
              id="guardian-isTermsAgreed"
              label="서비스 이용 약관에 동의합니다."
              checked={values.isTermsAgreed}
              onChange={(e) => set("isTermsAgreed", e.target.checked)}
              error={errors.isTermsAgreed}
            />
            <Checkbox
              id="guardian-isPrivacyAgreed"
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
            {busy ? "가입하는 중" : "가입"}
          </Button>
          <TermsDialog
            open={termsOpen}
            onClose={() => setTermsOpen(false)}
            onAgree={() => {
              set("isTermsAgreed", true);
              set("isPrivacyAgreed", true);
            }}
          />
        </>
      )}
    </form>
  );
}
