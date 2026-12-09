import { Alert, AppFrame, Button, ListState, PasswordInput, TextInput } from "@ai-care/ui";
import { useState, type FormEvent } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ApiError, NetworkError } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { NotAdminError, useSession, type SignedOutReason } from "../../session/SessionProvider.js";

export const NOT_ADMIN_MESSAGE = "관리자 계정만 사용할 수 있습니다.";

const SIGNED_OUT_MESSAGES: Record<SignedOutReason, string> = {
  NOT_ADMIN: NOT_ADMIN_MESSAGE,
  EXPIRED: "로그인이 만료됐습니다. 다시 로그인해 주세요.",
};

/** 로그인 실패를 화면 문구로 바꿉니다. ID와 비밀번호 중 무엇이 틀렸는지는 알려 주지 않습니다. */
export function loginErrorMessage(error: unknown): string {
  if (error instanceof NotAdminError) return NOT_ADMIN_MESSAGE;
  if (error instanceof ApiError) {
    switch (error.code) {
      case "AUTH_ROLE_FORBIDDEN":
        return NOT_ADMIN_MESSAGE;
      case "AUTH_INVALID_CREDENTIALS":
        return "로그인 ID 또는 비밀번호가 맞지 않습니다.";
      case "AUTH_LOGIN_LOCKED": {
        const sec = (error.details as { retryAfterSec?: number } | null)?.retryAfterSec;
        return typeof sec === "number"
          ? `로그인 시도가 많아 잠겼습니다. ${Math.max(1, Math.ceil(sec / 60))}분 뒤에 다시 시도해 주세요.`
          : "로그인 시도가 많아 잠시 잠겼습니다. 잠시 뒤 다시 시도해 주세요.";
      }
      case "AUTH_ACCOUNT_NOT_ACTIVE":
        return "사용이 정지된 계정입니다.";
      case "VALIDATION_FAILED":
        return "로그인 ID와 비밀번호를 입력해 주세요.";
      default:
        return "로그인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
    }
  }
  if (error instanceof NetworkError) return "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
  return "로그인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** `AD-001` 관리자 로그인. 로그인 ID와 비밀번호, 관리자 계정만 통과합니다(명세 05장 9). */
export function Login() {
  const { status, signedOutReason, login, retry } = useSession();
  const location = useLocation();
  const from = (location.state as { from?: { pathname: string; search?: string } } | null)?.from;
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 로그인이 만료돼 온 것이면 로그인 뒤 원래 화면으로 돌아갑니다(명세 01장 10).
  if (status === "authenticated") {
    const back = from && from.pathname !== ROUTES.login ? `${from.pathname}${from.search ?? ""}` : ROUTES.overview;
    return <Navigate to={back} replace />;
  }
  // 쿠키 확인이 끝나기 전에는 폼을 보이지 않습니다(확인의 늦은 결과가 방금 받은 토큰을 지우지 않게).
  if (status === "checking") {
    return (
      <AppFrame centered>
        <ListState state="loading" />
      </AppFrame>
    );
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(loginId.trim(), password);
    } catch (e) {
      setError(loginErrorMessage(e));
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  const notice = error ?? (signedOutReason ? SIGNED_OUT_MESSAGES[signedOutReason] : null);
  return (
    <AppFrame centered>
      <form className="flex flex-col gap-4" onSubmit={onSubmit} noValidate aria-label="관리자 로그인">
        <h1 className="text-big font-bold text-fg-strong">돌봄노트 관리자</h1>
        {status === "unreachable" ? (
          <ListState state="error" errorMessage="서버에 연결할 수 없습니다." onRetry={retry} />
        ) : null}
        {notice ? <Alert tone="danger">{notice}</Alert> : null}
        <TextInput
          label="로그인 ID"
          value={loginId}
          onChange={(e) => setLoginId(e.target.value)}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
        />
        <PasswordInput label="비밀번호" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        <Button type="submit" block disabled={busy}>
          {busy ? "로그인 중" : "로그인"}
        </Button>
      </form>
    </AppFrame>
  );
}
