import { GuardianLinkRequest } from "@ai-care/contracts";
import { Alert, Button, TextInput } from "@ai-care/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError, NetworkError } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { INVITE_UNUSABLE_MESSAGE, INVITE_USED_MESSAGE, inviteCodeErrorOf } from "../../features/signup/guardianForm.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";

type Field = "inviteCode" | "relationship";
type FieldErrors = Partial<Record<Field, string>>;

export const ALREADY_LINKED_MESSAGE = "이미 연결된 어르신입니다.";
const RELATIONSHIP_MESSAGE = "어르신과의 관계를 입력해 주세요. 예: 자녀";

/** 서버 오류를 칸 옆 문구와 폼 위 안내로 나눕니다. 코드 오류 문구는 `CM-021`과 같습니다(명세 05장 `GD-040`). */
function serverErrorOf(error: unknown): { fields: FieldErrors; message: string | null } {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "REGISTRATION_CODE_USED":
        return { fields: { inviteCode: INVITE_USED_MESSAGE }, message: null };
      case "REGISTRATION_CODE_EXPIRED":
        return { fields: { inviteCode: INVITE_UNUSABLE_MESSAGE }, message: null };
      case "GUARDIAN_ALREADY_LINKED":
        return { fields: { inviteCode: ALREADY_LINKED_MESSAGE }, message: null };
      case "VALIDATION_FAILED":
        return { fields: {}, message: "입력값을 확인해 주세요." };
    }
  }
  if (error instanceof NetworkError) return { fields: {}, message: "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요." };
  return { fields: {}, message: "연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
}

/**
 * GD-040 어르신 추가 (명세 02 F-AUTH-03, 05장 `GD-040`, 부록 B 151·364번, 이슈 #1002).
 * 이미 가입한 보호자가 다른 어르신의 초대 코드와 관계를 넣어 연결합니다. 코드는 제출할 때 서버가 한 번에 검사합니다(사전 확인 API 없음).
 * 연결되면 보호자 홈 목록을 다시 받고 `GD-010`으로 갑니다. 입력값은 이 화면 상태에만 두고 저장소·로그에 남기지 않습니다.
 */
export function GuardianLink() {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [inviteCode, setInviteCode] = useState("");
  const [relationship, setRelationship] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [focus, setFocus] = useState<{ field: Field } | null>(null);

  useEffect(() => {
    if (focus) document.getElementById(`guardian-link-${focus.field}`)?.focus();
  }, [focus]);

  function showErrors(next: FieldErrors) {
    setErrors(next);
    const first = (["inviteCode", "relationship"] as const).find((f) => next[f] !== undefined);
    if (first) setFocus({ field: first });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setNotice(null);
    const next: FieldErrors = {};
    const codeError = inviteCodeErrorOf(inviteCode);
    if (codeError) next.inviteCode = codeError;
    const parsed = GuardianLinkRequest.safeParse({ inviteCode, relationship });
    if (!parsed.success && parsed.error.issues.some((issue) => issue.path[0] === "relationship")) next.relationship = RELATIONSHIP_MESSAGE;
    if (!parsed.success || Object.keys(next).length > 0) return showErrors(next);
    setErrors({});
    setBusy(true);
    try {
      await api.linkGuardian(parsed.data);
      await queryClient.invalidateQueries({ queryKey: ["recipients", "guardian"] });
      navigate(ROUTES.guardianHome, { replace: true });
    } catch (error) {
      const { fields, message } = serverErrorOf(error);
      setNotice(message);
      showErrors(fields);
      setBusy(false);
    }
  }

  return (
    <AppShell title="어르신 추가" onBack={() => navigate(ROUTES.guardianHome)}>
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-busy={busy}>
        <p>담당 사회복지사나 관리자에게 받은 초대 코드를 입력하면 그 어르신과 연결됩니다.</p>
        {notice ? <Alert tone="danger">{notice}</Alert> : null}
        <TextInput
          id="guardian-link-inviteCode"
          label="초대 코드"
          hint="예: ABCD-EFGH-JKMN"
          value={inviteCode}
          onChange={(e) => {
            setInviteCode(e.target.value);
            setErrors((prev) => ({ ...prev, inviteCode: undefined }));
          }}
          error={errors.inviteCode}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
        />
        <TextInput
          id="guardian-link-relationship"
          label="어르신과의 관계"
          hint="예: 자녀, 배우자"
          value={relationship}
          onChange={(e) => {
            setRelationship(e.target.value);
            setErrors((prev) => ({ ...prev, relationship: undefined }));
          }}
          error={errors.relationship}
          maxLength={50}
          autoComplete="off"
        />
        <Button type="submit" block disabled={busy}>
          {busy ? "연결하는 중" : "연결"}
        </Button>
      </form>
    </AppShell>
  );
}
