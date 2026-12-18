import type { LiveClosedReason, LiveTokenResponse, LiveVideoToken } from "@ai-care/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type IncidentDetail } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { incidentQueryKey } from "../incident/queries.js";
import { useLiveClosed } from "./useLiveClosed.js";
import { useZeroRecheck } from "./useZeroRecheck.js";
import { liveRemainingSec, staffLiveState, type LiveTimeState } from "./view.js";

const EXTEND_REJECTED_TEXT = "더 연장할 수 없습니다.";
const EXTEND_FAILED_TEXT = "연장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
const START_FAILED_TEXT = "실시간 보기를 열지 못했습니다. 잠시 뒤 다시 시도해 주세요.";

function isCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}

/**
 * 담당자 화면(`ST-020`)의 남은 열람 시간과 "10분 연장"(명세 03 F-LIVE-01, 이슈 #183).
 * - 남은 시간은 사건 상세의 `live.expiresAt`으로 잽니다. 다른 담당자가 연장하면 서버의 `INCIDENT_UPDATED`로 상세를 다시 받아 바뀝니다.
 * - 연장하면 응답의 새 `expiresAt`으로 바로 다시 잡고, 상세를 다시 받아 `canExtendLive`(횟수를 다 쓰면 거짓)를 따릅니다.
 * - 남은 시간이 0이 되면 끝났다고 쓰지 않고 상세를 다시 받습니다(같은 시각이면 몇 초 간격으로 몇 번 더). 서버가 `live`를 비우면 그때 "열람 시간이 끝났습니다"입니다.
 */
export function useStaffLive(accountId: string, incidentId: string, detail: IncidentDetail | undefined, nowMs: number) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const queryKey = incidentQueryKey(accountId, incidentId);
  const closedReason = useLiveClosed(incidentId);

  // 이 화면에서 열람 중인 것을 본 적이 있는지. 본 뒤에 상세의 `live`가 사라지면 서버가 닫은 것입니다.
  const [seenFor, setSeenFor] = useState<string | null>(null);
  if (detail?.live?.expiresAt && seenFor !== incidentId) setSeenFor(incidentId);
  const state: LiveTimeState | null = detail ? staffLiveState(detail, closedReason, seenFor === incidentId, nowMs) : null;

  // 0이 되면 상세를 다시 받습니다. 서버가 `live`를 비우면 그때 닫힌 이유를 보입니다.
  const refetchDetail = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: incidentQueryKey(accountId, incidentId) }),
    [queryClient, accountId, incidentId],
  );
  useZeroRecheck(state?.kind === "OPEN" ? state.expiresAt : null, state?.kind === "OPEN" ? state.remainingSec : null, nowMs, refetchDetail);

  const mutation = useMutation({
    mutationFn: () => api.extendLive(incidentId),
    onSuccess: (data) => {
      queryClient.setQueryData<IncidentDetail>(queryKey, (prev) => (prev?.live ? { ...prev, live: { ...prev.live, expiresAt: data.expiresAt } } : prev));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  const notice = mutation.isError ? (isCode(mutation.error, "LIVE_EXTEND_NOT_ALLOWED") ? EXTEND_REJECTED_TEXT : EXTEND_FAILED_TEXT) : null;

  // "실시간"을 누르면 열람 토큰을 받아 사건 채널을 구독합니다(F-LIVE-02 1번, #184). 티켓은 1회용이라 다시 연결할 때마다 새로 받습니다.
  // 영상 접속 정보(`video`, #185)는 같은 응답에 옵니다. 영상에 동의하지 않은 대상자면 null이라 영상 영역이 없습니다.
  const [viewing, setViewing] = useState<{ incidentId: string; wsTicket: string | null; video: LiveVideoToken | null; failed: boolean } | null>(null);
  const request = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const fetchTicket = useCallback(async () => {
    const id = ++request.current;
    try {
      const token = await api.issueLiveTokens(incidentId);
      if (alive.current && id === request.current) setViewing({ incidentId, wsTicket: token.skeleton.wsTicket, video: token.video, failed: false });
    } catch {
      // 열람 시간이 끝난 경우(403)는 상세·`LIVE_CLOSED`가 닫힘을 알립니다. 여기서는 구독만 멈춥니다.
      if (alive.current && id === request.current) setViewing((prev) => ({ incidentId, wsTicket: null, video: prev?.incidentId === incidentId ? prev.video : null, failed: true }));
    }
  }, [api, incidentId]);
  const isViewing = viewing?.incidentId === incidentId;
  const wsTicket = isViewing ? viewing.wsTicket : null;
  const closed = state?.kind === "CLOSED";
  return {
    skeleton: {
      /** 구독 중(또는 시작 중)인지. 끝난 열람에서는 시작하지 못합니다. */
      isViewing: isViewing && !closed,
      wsTicket: closed ? null : wsTicket,
      /** 영상 접속 정보(#185). 영상 미동의·영상 기능 꺼짐·닫힘이면 null */
      video: closed || !isViewing ? null : viewing.video,
      canStart: !isViewing && state?.kind === "OPEN",
      start: () => {
        setViewing({ incidentId, wsTicket: null, video: null, failed: false });
        void fetchTicket();
      },
      renewTicket: () => void fetchTicket(),
      notice: isViewing && viewing.failed && !closed ? START_FAILED_TEXT : null,
    },
    state,
    extend: {
      canExtend: detail?.myPermissions.canExtendLive === true,
      isPending: mutation.isPending,
      onExtend: () => mutation.mutate(),
    },
    notice,
  };
}

type GuardianLive =
  | { phase: "IDLE" }
  | { phase: "STARTING" }
  | { phase: "OPEN"; token: LiveTokenResponse }
  | { phase: "CLOSED"; reason: LiveClosedReason }
  | { phase: "FAILED" };

/**
 * 보호자 화면(`GD-020`)의 "실시간 보기"와 남은 열람 시간(명세 05장 `GD-020` 요소 4, 이슈 #183). 연장 버튼은 없습니다.
 * - 보호자용 사건 상세에는 열람 시각이 없어(contracts `GuardianIncidentDetail`), 누르면 열람 토큰을 받고 그 `expiresAt`으로 잽니다.
 *   토큰(`skeleton.wsTicket`, `video`)은 이 화면에 떠 있는 동안만 들고 있고, 스켈레톤·영상 보기(#184·#185)가 씁니다.
 * - 남은 시간이 0이 되면 끝났다고 쓰지 않고 토큰을 다시 받습니다(같은 시각이면 몇 초 간격으로 몇 번 더). 담당자가 연장했으면 새 `expiresAt`으로 이어 가고,
 *   403 `LIVE_ACCESS_EXPIRED`이면 그때 끝났다고 보입니다.
 * - `LIVE_CLOSED`를 받거나 보던 중 사건이 끝나면(`isClosed`) 닫습니다.
 */
export function useGuardianLive(incidentId: string, isClosed: boolean, nowMs: number) {
  const { api } = useServices();
  const closedReason = useLiveClosed(incidentId);
  const [live, setLive] = useState<GuardianLive>({ phase: "IDLE" });
  const alive = useRef(true);
  const request = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fetchToken = useCallback(async () => {
    const id = ++request.current;
    try {
      const token = await api.issueLiveTokens(incidentId);
      if (alive.current && id === request.current) setLive((prev) => (prev.phase === "CLOSED" ? prev : { phase: "OPEN", token }));
    } catch (error) {
      if (!alive.current || id !== request.current) return;
      if (isCode(error, "LIVE_ACCESS_EXPIRED")) setLive({ phase: "CLOSED", reason: isClosed ? "INCIDENT_CLOSED" : "TIME_OVER" });
      else setLive((prev) => (prev.phase === "OPEN" ? prev : { phase: "FAILED" }));
    }
  }, [api, incidentId, isClosed]);

  const start = useCallback(() => {
    setLive({ phase: "STARTING" });
    void fetchToken();
  }, [fetchToken]);

  const isViewing = live.phase === "OPEN" || live.phase === "STARTING";
  // 서버가 닫았거나 보던 중 사건이 끝나면 닫습니다.
  useEffect(() => {
    if (!isViewing) return;
    if (closedReason) setLive({ phase: "CLOSED", reason: closedReason });
    else if (isClosed) setLive({ phase: "CLOSED", reason: "INCIDENT_CLOSED" });
  }, [isViewing, closedReason, isClosed]);

  const expiresAt = live.phase === "OPEN" ? live.token.expiresAt : null;
  const remainingSec = liveRemainingSec(expiresAt, nowMs);
  // 0이 되면 토큰을 다시 받아 서버에 묻습니다(연장됐으면 새 시각, 끝났으면 403).
  const recheckToken = useCallback(() => void fetchToken(), [fetchToken]);
  useZeroRecheck(expiresAt, remainingSec, nowMs, recheckToken);

  const state: LiveTimeState | null =
    live.phase === "CLOSED"
      ? { kind: "CLOSED", reason: live.reason }
      : expiresAt !== null && remainingSec !== null
        ? { kind: "OPEN", expiresAt, remainingSec }
        : null;
  return {
    state,
    token: live.phase === "OPEN" ? live.token : null,
    /** 닫히면 구독하지 않습니다(`LIVE_CLOSED`로 서버가 이미 구독을 끊었습니다). */
    wsTicket: live.phase === "OPEN" ? live.token.skeleton.wsTicket : null,
    renewTicket: recheckToken,
    /** 아직 시작하지 않았거나 실패해서 "실시간 보기" 버튼을 보일 때 */
    canStart: live.phase === "IDLE" || live.phase === "FAILED",
    isStarting: live.phase === "STARTING",
    start,
    notice: live.phase === "FAILED" ? START_FAILED_TEXT : null,
  };
}
