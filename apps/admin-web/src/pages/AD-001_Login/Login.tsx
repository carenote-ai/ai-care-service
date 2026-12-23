import { Alert, AppFrame, Button, ListState, PasswordInput, TextInput } from "@ai-care/ui";
import { useEffect, useRef, useState, type FormEvent } from "react";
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

/** 비밀번호 칸 아래에 보일 오류인지. 틀린 ID·비밀번호와 빈 값만 해당하고, 나머지는 알림 상자로 보입니다(`CM-010`과 같음). */
function isFieldError(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "AUTH_INVALID_CREDENTIALS" || error.code === "VALIDATION_FAILED");
}

const PASSWORD_ID = "ad001-password";

/**
 * `AD-001` 관리자 로그인. 로그인 ID와 비밀번호, 관리자 계정만 통과합니다(명세 05장 9).
 * 모양은 돌봄 앱 로그인(`CM-010`)과 같습니다. 관리자 웹은 PC 값을 쓰므로 `cn-login`이 이 화면에만 돌봄 앱 값을 겁니다.
 */
export function Login() {
  const { status, signedOutReason, login, retry } = useSession();
  const location = useLocation();
  const from = (location.state as { from?: { pathname: string; search?: string } } | null)?.from;
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 다시 로그인해 보면 "만료됐습니다" 같은 지난 안내는 지웁니다. 새 오류와 함께 보이지 않게 합니다.
  const [tried, setTried] = useState(false);
  // 칸 아래 오류가 그려진 뒤 그 칸으로 초점을 옮겨 화면 읽기 도구가 오류(`aria-describedby`)를 읽게 합니다.
  const focusPassword = useRef(false);
  useEffect(() => {
    if (!passwordError || !focusPassword.current) return;
    focusPassword.current = false;
    document.getElementById(PASSWORD_ID)?.focus();
  }, [passwordError]);

  // 로그인이 만료돼 온 것이면 로그인 뒤 원래 화면으로 돌아갑니다(명세 01장 10).
  if (status === "authenticated") {
    const back = from && from.pathname !== ROUTES.login ? `${from.pathname}${from.search ?? ""}` : ROUTES.overview;
    return <Navigate to={back} replace />;
  }
  // 쿠키 확인이 끝나기 전에는 폼을 보이지 않습니다(확인의 늦은 결과가 방금 받은 토큰을 지우지 않게).
  if (status === "checking") {
    return (
      <AppFrame centered>
        <div className="cn-login">
          <ListState state="loading" />
        </div>
      </AppFrame>
    );
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setTried(true);
    setError(null);
    setPasswordError(null);
    try {
      await login(loginId.trim(), password);
    } catch (e) {
      if (isFieldError(e)) {
        focusPassword.current = true;
        setPasswordError(loginErrorMessage(e));
      } else setError(loginErrorMessage(e));
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  const notice = error ?? (signedOutReason && !tried ? SIGNED_OUT_MESSAGES[signedOutReason] : null);
  return (
    <AppFrame centered>
      <form className="cn-login flex flex-col gap-6" onSubmit={onSubmit} noValidate aria-label="관리자 로그인">
        {/* 글자 제목 대신 가운데 로고 자리. 화면 읽기 도구용 제목은 남깁니다. */}
        <h1 className="sr-only">돌봄노트 관리자</h1>
        <div className="cn-logo-slot" aria-hidden />
        {status === "unreachable" ? (
          <ListState state="error" errorMessage="서버에 연결할 수 없습니다." onRetry={retry} />
        ) : null}
        {notice ? <Alert tone="danger">{notice}</Alert> : null}
        <div className="flex flex-col gap-4">
          <TextInput
            label="로그인 ID"
            value={loginId}
            onChange={(e) => setLoginId(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
          <PasswordInput
            id={PASSWORD_ID}
            label="비밀번호"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setPasswordError(null);
            }}
            autoComplete="current-password"
            error={passwordError}
          />
        </div>
        <Button type="submit" block disabled={busy}>
          {busy ? "로그인 중" : "로그인"}
        </Button>
      </form>
    </AppFrame>
  );
}
