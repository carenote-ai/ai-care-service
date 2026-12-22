import { Password } from "@ai-care/contracts";
import { Alert, AppFrame, Button, PasswordInput } from "@ai-care/ui";
import { useState, type FormEvent } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { ApiError, NetworkError } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";

/** 비밀번호 규칙 안내(명세 05장 `CM-011`). 규칙 자체는 contracts `Password`(8자 이상, 영문·숫자 포함)입니다. */
export const PASSWORD_RULE = "8자 이상, 영문과 숫자를 모두 포함해야 합니다.";

type Errors = { current?: string; next?: string; confirm?: string };

/** 서버 오류를 화면 문구로 바꿉니다. 같은 값이면 입력 칸 아래에, 그 밖의 서버·연결 오류는 위쪽 알림으로 보입니다. */
function serverError(error: unknown): { fields?: Errors; notice?: string } {
  if (error instanceof ApiError) {
    if (error.code === "AUTH_INVALID_CREDENTIALS") return { fields: { current: "임시 비밀번호가 맞지 않습니다." } };
    if (error.code === "VALIDATION_FAILED") {
      const reasons = (error.details as { fields?: { field: string; reason: string }[] } | null)?.fields ?? [];
      if (reasons.some((f) => f.field === "newPassword" && f.reason === "same_as_current")) {
        return { fields: { next: "임시 비밀번호와 다른 비밀번호를 정해 주세요." } };
      }
      return { fields: { next: PASSWORD_RULE } };
    }
  }
  if (error instanceof NetworkError || (error instanceof ApiError && error.status >= 500)) {
    return { notice: "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요." };
  }
  return { notice: "비밀번호를 바꾸지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
}

/**
 * CM-011 새 비밀번호 설정 (명세 02 F-AUTH-09, 05장 `CM-011`, 이슈 #163).
 * 관리자가 임시 비밀번호로 초기화한 계정이 로그인하면 다른 화면보다 먼저 보이고 건너뛸 수 없습니다(`RequireAuth`가 다른 경로를 막음).
 * 임시 비밀번호(지금 비밀번호)와 새 비밀번호·확인을 받아 `PATCH /users/me`로 바꾸고, 저장하면 권한 설정(`CM-040`)이나 역할별 홈으로 갑니다.
 * 임시 비밀번호와 같은 값은 서버도 400으로 거부합니다. 비밀번호 값은 어디에도 저장하거나 로그로 남기지 않습니다.
 */
export function NewPassword() {
  const { mustChangePassword, changePassword } = useSession();
  const navigate = useNavigate();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 임시 비밀번호 상태가 아니면(이미 바꿨거나 새로 고침 뒤) 이 화면에 머물 이유가 없습니다.
  // 바꾼 직후에는 `navigate`가 먼저 가므로 여기서 한 번 더 보내도 같은 곳입니다.
  if (!mustChangePassword && !busy) return <Navigate to={ROUTES.start} replace />;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const found: Errors = {};
    if (current === "") found.current = "임시 비밀번호를 입력해 주세요.";
    if (!Password.safeParse(next).success) found.next = PASSWORD_RULE;
    else if (next === current) found.next = "임시 비밀번호와 다른 비밀번호를 정해 주세요.";
    if (confirm !== next) found.confirm = "새 비밀번호와 같게 입력해 주세요.";
    setErrors(found);
    setNotice(null);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      const destination = await changePassword(current, next);
      if (destination.kind === "route") navigate(destination.to, { replace: true });
    } catch (error) {
      const { fields, notice: message } = serverError(error);
      setErrors(fields ?? {});
      setNotice(message ?? null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppFrame centered>
      <form className="flex flex-col gap-6" onSubmit={onSubmit} noValidate aria-labelledby="cm011-title">
        <h1 id="cm011-title" className="text-big font-bold text-fg-strong">새 비밀번호 설정</h1>
        <Alert tone="info">임시 비밀번호로 로그인했습니다. 새 비밀번호를 정해 주세요</Alert>
        {notice ? <Alert tone="danger">{notice}</Alert> : null}
        <div className="flex flex-col gap-4">
          <PasswordInput
            label="임시 비밀번호"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            autoComplete="current-password"
            error={errors.current}
          />
          <PasswordInput
            label="새 비밀번호"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            autoComplete="new-password"
            hint={PASSWORD_RULE}
            error={errors.next}
          />
          <PasswordInput
            label="새 비밀번호 확인"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            error={errors.confirm}
          />
        </div>
        <Button type="submit" block disabled={busy}>
          {busy ? "변경 중" : "변경하고 계속"}
        </Button>
      </form>
    </AppFrame>
  );
}
