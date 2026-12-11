import {
  Alert,
  AppFrame,
  Button,
  Icon,
  PasswordInput,
  TextInput,
} from "@ai-care/ui";
import { useState, type FormEvent } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { ApiError, NetworkError } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { BLOCK_MESSAGES } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { StartScreen } from "../CM-001_Start/StartScreen.js";

/** 로그인 실패를 화면 문구로 바꿉니다(명세 CM-010 4번). ID와 비밀번호 중 무엇이 틀렸는지는 알려 주지 않습니다. */
export function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "AUTH_INVALID_CREDENTIALS":
        return "로그인 ID 또는 비밀번호가 맞지 않습니다.";
      case "AUTH_LOGIN_LOCKED": {
        const sec = (error.details as { retryAfterSec?: number } | null)
          ?.retryAfterSec;
        return typeof sec === "number"
          ? `로그인 시도가 많아 잠겼습니다. ${Math.max(1, Math.ceil(sec / 60))}분 뒤에 다시 시도해 주세요.`
          : "로그인 시도가 많아 잠시 잠겼습니다. 잠시 뒤 다시 시도해 주세요.";
      }
      case "AUTH_ACCOUNT_NOT_ACTIVE":
        return BLOCK_MESSAGES.SUSPENDED;
      case "AUTH_ROLE_FORBIDDEN":
        return BLOCK_MESSAGES.ADMIN;
      case "VALIDATION_FAILED":
        return "로그인 ID와 비밀번호를 입력해 주세요.";
      default:
        return "로그인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
    }
  }
  if (error instanceof NetworkError)
    return "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
  return "로그인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** 입력 칸 아래에 보일 오류. 화면 위 알림 상자는 화면을 밀어서, 입력을 고치면 되는 오류는 칸 아래에 둡니다. */
type FieldErrors = {
  loginId?: string | undefined;
  password?: string | undefined;
};
const PASSWORD_HINT = "비밀번호를 잊었으면 기관 관리자에게 문의하세요.";

/** 칸 아래에 보일 오류인지. 틀린 ID·비밀번호와 빈 값만 해당하고, 잠금·정지·연결 실패는 알림 상자로 보입니다. */
function isFieldError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "AUTH_INVALID_CREDENTIALS" ||
      error.code === "VALIDATION_FAILED")
  );
}

/** CM-010 로그인. 성공하면 계정 상태에 따라 `CM-030`·`CM-011`·`CM-040`·역할별 홈으로 갑니다. */
export function Login() {
  const { status, destination, blocked, login } = useSession();
  const location = useLocation();
  const navState = location.state as {
    from?: { pathname: string; search?: string; hash?: string };
    notice?: string;
  } | null;
  const from = navState?.from;
  // 가입 신청 뒤 바로 로그인하지 못해 넘어온 경우의 안내(CM-020).
  const info = typeof navState?.notice === "string" ? navState.notice : null;
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  // 로그인한 상태면 갈 곳으로 보냅니다. 로그인이 만료돼 온 것이면 홈으로 가는 경우에만 원래 화면으로 돌아가고,
  // 승인 대기·새 비밀번호·권한 설정이 먼저인 계정은 그 화면부터 봅니다(5장 11).
  if (status === "authenticated" && destination) {
    const back =
      isHome(destination) && from
        ? `${from.pathname}${from.search ?? ""}${from.hash ?? ""}`
        : destination;
    return <Navigate to={back} replace />;
  }
  // 앱을 열 때의 세션 확인이 끝나기 전에는 로그인 폼을 보이지 않습니다. 확인과 로그인이 겹치면 확인 쪽의 늦은 결과가
  // 방금 받은 접근 토큰을 지우거나 새 비밀번호 설정(CM-011) 여부를 덮어쓸 수 있습니다.
  if (status === "checking") return <StartScreen />;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    // 빈 칸은 서버에 보내지 않고 그 칸 아래에 바로 알립니다.
    const empty: FieldErrors = {};
    if (loginId.trim() === "") empty.loginId = "로그인 ID를 입력해 주세요.";
    if (password === "") empty.password = "비밀번호를 입력해 주세요.";
    setFieldErrors(empty);
    if (empty.loginId || empty.password) return;
    setBusy(true);
    try {
      const result = await login(loginId.trim(), password);
      if (result.kind === "blocked") setError(BLOCK_MESSAGES[result.reason]);
    } catch (e) {
      // ID와 비밀번호 중 무엇이 틀렸는지 알려 주지 않으므로 마지막 칸(비밀번호) 아래에 둡니다.
      if (isFieldError(e)) setFieldErrors({ password: loginErrorMessage(e) });
      else setError(loginErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const notice = error ?? (blocked ? BLOCK_MESSAGES[blocked] : null);
  return (
    <AppFrame centered>
      <form className="flex flex-col gap-6" onSubmit={onSubmit} noValidate>
        {/* 글자 제목 대신 가운데 로고 자리. 화면 읽기 도구용 제목은 남깁니다. */}
        <h1 className="sr-only">돌봄노트</h1>
        <div className="cn-logo-slot" aria-hidden />
        {notice ? (
          <Alert tone="danger">{notice}</Alert>
        ) : info ? (
          <Alert tone="info">{info}</Alert>
        ) : null}
        <div className="flex flex-col gap-4">
          <TextInput
            label="로그인 ID"
            value={loginId}
            onChange={(e) => {
              setLoginId(e.target.value);
              if (fieldErrors.loginId)
                setFieldErrors((f) => ({ ...f, loginId: undefined }));
            }}
            error={fieldErrors.loginId}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
          <PasswordInput
            label="비밀번호"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldErrors.password)
                setFieldErrors((f) => ({ ...f, password: undefined }));
            }}
            autoComplete="current-password"
            error={fieldErrors.password}
            // 빈 칸 오류는 안내 글 자리에 바꿔 넣어 화면이 밀리지 않게 합니다. 틀린 비밀번호일 때는 안내를 같이 보입니다.
            hint={
              fieldErrors.password && password === ""
                ? undefined
                : PASSWORD_HINT
            }
          />
        </div>
        <Button type="submit" block disabled={busy}>
          {busy ? "로그인 중" : "로그인"}
        </Button>
        <nav className="flex flex-col gap-6" aria-label="가입">
          <p className="cn-divider-text">처음이신가요?</p>
          <div className="flex gap-2">
            <Link
              className="krds-btn tertiary small cn-chip-link"
              to={ROUTES.signupCareWorker}
            >
              담당자 가입
              <Icon name="angle" className="cn-chevron" />
            </Link>
            <Link
              className="krds-btn tertiary small cn-chip-link"
              to={ROUTES.signupGuardian}
            >
              <span>
                보호자 가입<span className="sr-only">(초대 코드)</span>
              </span>
              <Icon name="angle" className="cn-chevron" />
            </Link>
          </div>
          <p className="-mt-3 text-center text-meta text-fg-subtle">
            보호자는 기관에서 받은 초대 코드로 가입합니다.
          </p>
        </nav>
      </form>
    </AppFrame>
  );
}

const HOMES: readonly string[] = [
  ROUTES.careWorkerHome,
  ROUTES.socialWorkerHome,
  ROUTES.guardianHome,
];
function isHome(path: string): boolean {
  return HOMES.includes(path);
}
