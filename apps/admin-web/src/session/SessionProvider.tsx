import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, NetworkError, type AdminApi, type Me } from "../api/index.js";
import type { SessionManager } from "./SessionManager.js";

export interface Services {
  api: AdminApi;
  session: SessionManager;
}

const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("SessionProvider 안에서만 쓸 수 있습니다.");
  return services;
}

/**
 * - `checking`: 처음 열거나 새로 고침한 뒤 쿠키로 세션을 잇는 중
 * - `unreachable`: 서버에 닿지 못해 세션을 확인하지 못함(로그인이 풀린 것이 아님)
 */
export type SessionStatus = "checking" | "anonymous" | "authenticated" | "unreachable";

/** 로그인 화면이 보일 안내. 관리자가 아닌 계정, 로그인이 만료됨 */
export type SignedOutReason = "NOT_ADMIN" | "EXPIRED";

export interface SessionValue {
  status: SessionStatus;
  me: Me | null;
  signedOutReason: SignedOutReason | null;
  /** 비밀번호 확인 → (#164 인증번호) → 내 정보 확인. 오류는 `ApiError`·`NetworkError`로 던집니다. */
  login(loginId: string, password: string): Promise<void>;
  logout(): Promise<void>;
  retry(): void;
}

const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("SessionProvider 안에서만 쓸 수 있습니다.");
  return value;
}

interface State {
  status: SessionStatus;
  me: Me | null;
  signedOutReason: SignedOutReason | null;
}

const CHECKING: State = { status: "checking", me: null, signedOutReason: null };
const anonymous = (signedOutReason: SignedOutReason | null = null): State => ({ status: "anonymous", me: null, signedOutReason });

/** 관리자가 아닌 계정. 서버도 로그인에서 막지만(403 `AUTH_ROLE_FORBIDDEN`), 쿠키로 이은 세션에서 한 번 더 확인합니다. */
export class NotAdminError extends Error {
  constructor() {
    super("관리자 계정만 사용할 수 있습니다.");
    this.name = "NotAdminError";
  }
}

export function SessionProvider({ services, children }: { services: Services; children: ReactNode }) {
  const { api, session } = services;
  const [state, setState] = useState<State>(CHECKING);
  const [attempt, setAttempt] = useState(0);
  const loginRunning = useRef(false);

  /**
   * 내 정보를 받아 관리자인지 확인합니다. 아니면 메모리 토큰만 버리고 로그인 화면으로 보냅니다.
   * 서버 로그아웃(`DELETE /auth/sessions/current`)은 부르지 않습니다: 로컬에서 care-app과 쿠키를 함께 쓸 때
   * 담당자의 갱신 토큰을 폐기하게 됩니다(`SessionManager.discard`). 사용자가 누른 로그아웃만 서버에 알립니다.
   */
  const enter = useCallback(async (): Promise<void> => {
    const me = await api.getMe();
    if (me.role !== "ADMIN") {
      session.discard();
      setState(anonymous("NOT_ADMIN"));
      throw new NotAdminError();
    }
    setState({ status: "authenticated", me, signedOutReason: null });
  }, [api, session]);

  // 처음 열 때·새로 고침 뒤: 쿠키로 `POST /auth/tokens`를 불러 세션을 잇습니다(이슈 #84 할 일 2).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setState(CHECKING);
      try {
        const restored = await session.restore();
        if (cancelled || loginRunning.current) return;
        if (!restored) {
          setState(anonymous());
          return;
        }
        await enter();
      } catch (error) {
        if (cancelled || loginRunning.current || error instanceof NotAdminError) return;
        if (error instanceof NetworkError || (error instanceof ApiError && error.status >= 500)) {
          setState({ status: "unreachable", me: null, signedOutReason: null });
          return;
        }
        setState(anonymous());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session, enter, attempt]);

  // 갱신까지 실패하면 로그인 화면으로 갑니다. 보호 화면은 로그인 뒤 원래 주소로 돌아옵니다.
  useEffect(() => session.onSessionLost(() => setState(anonymous("EXPIRED"))), [session]);

  const login = useCallback(
    async (loginId: string, password: string) => {
      loginRunning.current = true;
      try {
        await session.login(loginId, password);
        // #164: 응답에 인증번호 단계(`challengeId`)가 오면 여기서 `AD-002`로 보내고, 확인이 끝난 뒤 `enter()`를 부릅니다.
        await enter();
      } finally {
        loginRunning.current = false;
      }
    },
    [session, enter],
  );

  const logout = useCallback(async () => {
    try {
      await session.logout();
    } finally {
      setState(anonymous());
    }
  }, [session]);

  const value = useMemo<SessionValue>(
    () => ({ ...state, login, logout, retry: () => setAttempt((n) => n + 1) }),
    [state, login, logout],
  );

  return (
    <ServicesContext.Provider value={services}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </ServicesContext.Provider>
  );
}
