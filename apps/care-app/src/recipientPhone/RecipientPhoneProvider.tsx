import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { PhoneStatus, RecipientPhoneSession } from "./phoneSession.js";

const PhoneContext = createContext<RecipientPhoneSession | null>(null);

/** 대상자 폰 세션을 화면에 넘깁니다(F-AUTH-11, #169). 담당자 로그인 세션(`SessionProvider`)과 따로입니다. */
export function RecipientPhoneProvider({ session, children }: { session: RecipientPhoneSession; children: ReactNode }) {
  return <PhoneContext.Provider value={session}>{children}</PhoneContext.Provider>;
}

export function useRecipientPhoneSession(): RecipientPhoneSession {
  const session = useContext(PhoneContext);
  if (!session) throw new Error("RecipientPhoneProvider 안에서만 쓸 수 있습니다.");
  return session;
}

const NEVER = () => () => {};
const UNREGISTERED = (): PhoneStatus => "unregistered";

/**
 * 등록 상태. 상태가 바뀌면(등록, 연결 끊김) 화면이 다시 그려집니다.
 * 제공자가 없으면(대상자 폰과 상관없는 시험·화면) 등록하지 않은 것으로 봅니다.
 */
export function usePhoneStatus(): PhoneStatus {
  const session = useContext(PhoneContext);
  return useSyncExternalStore(session ? session.subscribe : NEVER, session ? session.getStatus : UNREGISTERED);
}
