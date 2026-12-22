import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, NetworkError, type CareApi, type Me } from "../api/index.js";
import type { AlertFeedback } from "../features/emergency/feedback.js";
import type { PermissionStore } from "../permissions/permissionStore.js";
import { needsPermissionSetup } from "../permissions/steps.js";
import type { EmergencyBandTarget } from "../push/emergencyBand.js";
import type { PushSource } from "../push/index.js";
import type { PushTokenStore } from "../push/pushTokenStore.js";
import type { RealtimeSource } from "../realtime/index.js";
import { ROUTES } from "../routes.js";
import { decideDestination, type BlockReason, type Destination } from "./destination.js";
import type { OfflineListStore } from "../offline/offlineList.js";
import type { OfflineViewLogQueue } from "../offline/offlineViewLogs.js";
import type { VisitLogDraftStore } from "../offline/visitLogDraft.js";
import type { VersionGate } from "../version/versionGate.js";
import type { SessionManager } from "./SessionManager.js";

export interface Services {
  api: CareApi;
  session: SessionManager;
  /** 사용자 WebSocket에서 오는 사건 변경 (명세 06장 5) */
  realtime: RealtimeSource;
  /** 앱이 켜져 있을 때 받는 푸시 (명세 06장 6) */
  push: PushSource;
  /** 긴급 창의 소리·진동 */
  feedback: AlertFeedback;
  /** 폰의 알림·절전·방해 금지 설정. PC 브라우저는 `null`입니다. */
  permissions: PermissionStore | null;
  /** 이 기기에 등록한 `pushTokenId` */
  pushTokenStore: PushTokenStore;
  /** 서버 없이 보는 목록(F-OPS-07). 담당자 앱 셸(Android)에만 있고 PC 브라우저는 `null`·없음입니다. */
  offlineList?: OfflineListStore | null;
  /** 서버 없이 본 기록(F-OPS-07). 담당자 앱 셸(Android)에만 있습니다. */
  offlineViewLogs?: OfflineViewLogQueue | null;
  /** 안부확인 입력 임시 저장(F-VLOG-06). 앱 셸(Android)에만 있고 PC 브라우저는 `null`·없음이라 임시 저장을 하지 않습니다. */
  visitLogDraft?: VisitLogDraftStore | null;
  /** 서버가 앱 버전을 거절했는지(`CM-091`) */
  versionGate?: VersionGate | null;
  /** 로그인 전 긴급 띠가 보일 사건(#127). 긴급 알림을 눌러 내장 화면으로 열렸을 때만 있습니다. */
  emergencyBand?: EmergencyBandTarget | null;
}

const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("ServicesProvider 안에서만 쓸 수 있습니다.");
  return services;
}

/**
 * - `checking`: 앱을 열고 저장된 세션을 확인하는 중 (CM-001)
 * - `unreachable`: 서버에 닿지 못해 세션을 확인하지 못함 (로그인이 풀린 것이 아님)
 */
export type SessionStatus = "checking" | "anonymous" | "authenticated" | "unreachable";

export interface SessionValue {
  status: SessionStatus;
  me: Me | null;
  /** 로그인이 끝난 뒤 처음 갈 곳. 로그인한 상태에서만 있음 */
  destination: string | null;
  /** 임시 비밀번호로 로그인해 새 비밀번호 설정(`CM-011`)을 마쳐야 하는지 (로그인 응답 값) */
  mustChangePassword: boolean;
  /** 앞서 들어갈 수 없다고 막은 이유(관리자·정지 계정). 로그인 화면이 안내 문구로 보임 */
  blocked: BlockReason | null;
  /** 사용자가 직접 로그아웃해 로그인이 풀렸는지. 이때는 로그인 뒤 원래 화면으로 돌아가지 않고 갈 곳으로 감 */
  loggedOut: boolean;
  /** 로그인. 성공하면 갈 곳을, 막히면 그 이유를 돌려줌. 서버 오류는 `ApiError`·`NetworkError`로 던짐 */
  login(loginId: string, password: string): Promise<Destination>;
  logout(): Promise<void>;
  /**
   * 내 정보를 다시 받아 갈 곳을 새로 정합니다(승인 대기 화면 `CM-030`의 새로 고침·재신청 뒤).
   * 승인·재신청으로 역할이 바뀌었을 수 있어 접근 토큰을 먼저 다시 받습니다. 갱신이 실패하면 로그인이 풀립니다.
   * 승인됐으면 `destination`이 홈 등으로 바뀝니다. 서버 오류는 `ApiError`·`NetworkError`로 던집니다.
   */
  refresh(): Promise<Destination>;
  /**
   * 새 비밀번호 설정(`CM-011`). 서버가 지금 비밀번호를 확인하고 임시 비밀번호 상태를 풉니다. 성공하면 갈 곳을 새로 정해 돌려줍니다.
   * 오류(`ApiError`·`NetworkError`)는 그대로 던집니다.
   */
  changePassword(currentPassword: string, newPassword: string): Promise<Destination>;
  /** 서버에 닿지 못했을 때 세션 확인을 다시 함 */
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
  destination: string | null;
  mustChangePassword: boolean;
  blocked: BlockReason | null;
  loggedOut: boolean;
}

const CHECKING: State = { status: "checking", me: null, destination: null, mustChangePassword: false, blocked: null, loggedOut: false };
const ANONYMOUS: State = { status: "anonymous", me: null, destination: null, mustChangePassword: false, blocked: null, loggedOut: false };

export function SessionProvider({ services, children }: { services: Services; children: ReactNode }) {
  const { api, session, permissions, pushTokenStore, visitLogDraft } = services;
  const queryClient = useQueryClient();
  const [state, setState] = useState<State>(CHECKING);
  const [attempt, setAttempt] = useState(0);
  const loginRunning = useRef(false);
  /** 로그인이 풀릴 때마다 늘어납니다. 그 전에 보낸 내 정보 요청의 응답이 늦게 와서 세션을 되살리지 않게 합니다. */
  const generation = useRef(0);

  /**
   * 로그인이 풀릴 때(로그아웃, 갱신 실패, 들어갈 수 없는 계정): 앞 사람이 받은 서버 자료(대상자 목록 등)를 지웁니다.
   * 같은 기기에서 다음 사람이 로그인했을 때 앞 사람의 자료가 캐시에서 먼저 보이지 않게 하려는 것입니다.
   */
  const signOut = useCallback(
    (next: State) => {
      generation.current += 1;
      queryClient.clear();
      setState(next);
    },
    [queryClient],
  );

  /** 로그인 직후와 앱을 열 때 공통: 내 정보를 받아 갈 곳을 정하고, 막히면 로그아웃합니다. */
  const enter = useCallback(
    async (mustChangePassword: boolean, startedAt = generation.current): Promise<Destination> => {
      const me = await api.getMe();
      const permissionStatus = permissions ? await permissions.refresh() : null;
      // 응답을 기다리는 동안 로그아웃했으면 결과를 버립니다.
      if (startedAt !== generation.current) return { kind: "route", to: ROUTES.login };
      // 로그인 응답의 값에 더해 내 정보의 값도 봅니다(앱을 다시 열어 이어 가는 세션은 로그인 응답이 없음).
      mustChangePassword = mustChangePassword || me.mustChangePassword === true;
      const destination = decideDestination({
        role: me.role,
        status: me.status,
        mustChangePassword,
        needsPermissionSetup: needsPermissionSetup(me.role, permissionStatus),
      });
      if (destination.kind === "blocked") {
        await session.logout().catch(() => {});
        signOut({ ...ANONYMOUS, blocked: destination.reason });
        return destination;
      }
      setState({ status: "authenticated", me, destination: destination.to, mustChangePassword, blocked: null, loggedOut: false });
      return destination;
    },
    [api, session, permissions, signOut],
  );

  // 앱을 열 때 이어 갈 세션이 있는지 확인합니다(CM-001). PC 브라우저는 쿠키로 갱신을 불러 봅니다.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setState(CHECKING);
      try {
        const restored = await session.restore();
        if (cancelled || loginRunning.current) return;
        if (restored) await enter(false);
        else setState(ANONYMOUS);
      } catch (error) {
        if (cancelled) return;
        const unreachable = error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
        setState(unreachable ? { ...CHECKING, status: "unreachable" } : ANONYMOUS);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session, enter, attempt]);

  // 갱신까지 실패해 로그인이 풀렸을 때: 로그인 화면으로 보냅니다(RequireAuth가 원래 화면을 기억해 둠).
  useEffect(() => session.onSessionLost(() => signOut(ANONYMOUS)), [session, signOut]);

  const value = useMemo<SessionValue>(
    () => ({
      ...state,
      async login(loginId, password) {
        loginRunning.current = true;
        setState((prev) => (prev.blocked ? { ...prev, blocked: null } : prev));
        try {
          const result = await session.login(loginId, password);
          return await enter(result.mustChangePassword);
        } finally {
          loginRunning.current = false;
        }
      },
      async logout() {
        try {
          await session.logout(pushTokenStore.get() ?? undefined);
          pushTokenStore.clear();
        } catch {
          // 서버의 로그아웃이 실패해도 이 기기에서는 로그인이 풀립니다.
        }
        // 로그아웃하면 안부확인 입력 임시 저장을 지웁니다(F-VLOG-06). 지우지 못해도 로그아웃은 합니다(다른 사람에게는 보이지 않고 기한이 지나면 지워짐).
        await visitLogDraft?.clear().catch(() => undefined);
        signOut({ ...ANONYMOUS, loggedOut: true });
      },
      async refresh() {
        const startedAt = generation.current;
        // 서버는 토큰의 역할이 DB 역할과 다르면 401 `AUTH_TOKEN_INVALID`를 주고, 클라이언트는 이 오류에서 갱신하지 않습니다.
        // 관리자가 다른 역할로 승인했거나 재신청에서 역할을 바꿨으면 지금 토큰으로는 내 정보를 못 받으므로, 먼저 새 토큰을 받습니다.
        if (!(await session.refreshAccessToken())) {
          session.handleSessionLost();
          throw new ApiError("AUTH_TOKEN_INVALID", "로그인이 풀렸습니다. 다시 로그인해 주세요.", 401, null, null);
        }
        return enter(state.mustChangePassword, startedAt);
      },
      async changePassword(currentPassword, newPassword) {
        const startedAt = generation.current;
        await session.changePassword(currentPassword, newPassword);
        return enter(false, startedAt);
      },
      retry: () => setAttempt((n) => n + 1),
    }),
    [state, session, enter, signOut, pushTokenStore, visitLogDraft],
  );

  return (
    <ServicesContext.Provider value={services}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </ServicesContext.Provider>
  );
}
