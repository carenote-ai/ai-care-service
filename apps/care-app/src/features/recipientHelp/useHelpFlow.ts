import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client.js";
import type { RecipientPhoneSession } from "../../recipientPhone/phoneSession.js";
import { cancelHelp, requestHelp } from "./api.js";

// 도움 요청 흐름 (명세 03 F-DET-05, 05장 `RC-010`·`RC-011`, 이슈 #171).
// - 취소할 수 있는 남은 시간은 서버가 DB 시각으로 줍니다(`me.helpRequest.cancelRemainingSec`). 기기 시계로 마감을 세지 않고, 받은 초를 이 기기에서 1초씩 줄이기만 합니다.
// - "119에 신고했습니다"는 접수 결과가 `ACCEPTED`일 때만 보입니다(F-ESC-07). 그 전에는 "접수 확인 중"입니다.
// - 서버에 닿지 않으면 같은 요청을 다시 시도하지만(F-DET-05 6번) 요청을 쌓아 두지 않습니다. 실패 안내를 닫거나 화면을 떠나면 다시 시도도 멈춥니다.

/** 서버에 닿지 못했을 때 같은 요청을 다시 보내는 간격(ms). 화면이 떠 있는 동안만 보냅니다. 서버 설정 값이 아니라 화면의 재시도 박자입니다. */
export const RETRY_MS = 3000;
/** 접수 결과·본인 확인 답을 서버에 다시 묻는 간격(ms) */
export const POLL_MS = 2000;
/** "취소했습니다"를 보여 주는 시간(ms) */
export const CANCELLED_SHOW_MS = 2500;

export type HelpState =
  | { kind: "idle" }
  | { kind: "sending" }
  /** 서버에 닿지 않음(`retrying`) 또는 서버가 거절함 */
  | { kind: "unreachable"; retrying: boolean }
  /** `RC-011`: 취소할 수 있는 남은 초 */
  | { kind: "countdown"; incidentId: string; remainingSec: number; cancelFailed: boolean }
  | { kind: "cancelled" }
  /** 취소 시간이 끝나 119 접수를 기다림(또는 취소할 수 없는 합쳐진 요청) */
  | { kind: "waiting"; incidentId: string }
  | { kind: "reported" }
  /** 119 접수에 실패함 */
  | { kind: "callFailed" };

function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

export interface HelpFlow {
  state: HelpState;
  /** 3초 길게 누름이 끝났을 때 */
  submit(): void;
  cancel(): void;
  /** 실패 안내·"신고했습니다"를 닫고 `RC-010`으로 돌아갑니다. 다시 시도도 멈춥니다. */
  dismiss(): void;
}

export function useHelpFlow(phone: RecipientPhoneSession): HelpFlow {
  const [state, setState] = useState<HelpState>({ kind: "idle" });
  /** 진행 중인 요청·재시도의 세대. 닫거나 새로 시작하면 올려 앞 세대의 응답을 버립니다. */
  const generation = useRef(0);
  const mounted = useRef(true);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 마지막으로 본 사건 ID와, 사용자가 닫은 사건 ID. 닫은 사건은 앱이 앞으로 돌아와도 다시 띄우지 않습니다. */
  const lastIncident = useRef<string | null>(null);
  const dismissedIncident = useRef<string | null>(null);

  const stopRetry = () => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      stopRetry();
    };
  }, []);

  /** 서버 시각 기준 남은 취소 시간을 읽어 `RC-011`을 엽니다. 읽지 못하면 취소 없이 접수를 기다립니다. */
  const openCountdown = useCallback(
    async (incidentId: string, gen: number) => {
      const me = await phone.fetchMe();
      if (gen !== generation.current || !mounted.current) return;
      const remaining = me?.helpRequest?.cancelRemainingSec ?? null;
      setState(remaining !== null && remaining > 0 ? { kind: "countdown", incidentId, remainingSec: remaining, cancelFailed: false } : { kind: "waiting", incidentId });
    },
    [phone],
  );

  const send = useCallback(
    (clientRequestId: string, gen: number) => {
      requestHelp(phone.http, clientRequestId).then(
        (response) => {
          if (gen !== generation.current || !mounted.current) return;
          lastIncident.current = response.incidentId;
          // 진행 중인 사건에 합쳐진 요청은 바로 119로 넘어가 취소할 수 없습니다.
          if (response.isMerged || response.cancelDeadlineAt === null) setState({ kind: "waiting", incidentId: response.incidentId });
          else void openCountdown(response.incidentId, gen);
        },
        (error: unknown) => {
          if (gen !== generation.current || !mounted.current) return;
          // 서버가 답하며 거절한 요청(4xx, 요청 한도 등)은 다시 보내지 않습니다. 닿지 못한 요청과 서버 오류(5xx)만 같은 `clientRequestId`로 다시 보냅니다.
          if (error instanceof ApiError && error.status < 500) {
            setState({ kind: "unreachable", retrying: false });
            return;
          }
          setState({ kind: "unreachable", retrying: true });
          retryTimer.current = setTimeout(() => {
            if (gen === generation.current && mounted.current) send(clientRequestId, gen);
          }, RETRY_MS);
        },
      );
    },
    [phone, openCountdown],
  );

  const submit = useCallback(() => {
    stopRetry();
    generation.current += 1;
    dismissedIncident.current = null;
    setState({ kind: "sending" });
    send(newRequestId(), generation.current);
  }, [send]);

  const cancel = useCallback(() => {
    const current = state;
    if (current.kind !== "countdown") return;
    const gen = generation.current;
    cancelHelp(phone.http, current.incidentId).then(
      () => {
        if (gen !== generation.current || !mounted.current) return;
        generation.current += 1;
        setState({ kind: "cancelled" });
      },
      (error: unknown) => {
        if (gen !== generation.current || !mounted.current) return;
        // 이미 119 접수가 시작돼 취소할 수 없으면(서버가 거절) 접수를 기다립니다. 닿지 못했으면 시간이 남은 동안 다시 누를 수 있습니다.
        if (error instanceof ApiError) setState({ kind: "waiting", incidentId: current.incidentId });
        else setState((s) => (s.kind === "countdown" ? { ...s, cancelFailed: true } : s));
      },
    );
  }, [phone, state]);

  const dismiss = useCallback(() => {
    stopRetry();
    dismissedIncident.current = lastIncident.current;
    generation.current += 1;
    setState({ kind: "idle" });
  }, []);

  // 남은 초를 1초씩 줄이고, 0이 되면 접수를 기다립니다.
  const countdownKey = state.kind === "countdown" ? state.incidentId : null;
  useEffect(() => {
    if (countdownKey === null) return;
    const timer = setInterval(() => {
      setState((s) => {
        if (s.kind !== "countdown") return s;
        return s.remainingSec <= 1 ? { kind: "waiting", incidentId: s.incidentId } : { ...s, remainingSec: s.remainingSec - 1 };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [countdownKey]);

  // 접수 결과를 기다리는 동안 서버에 묻습니다. 사건이 끝났으면(취소됨 등) 처음 화면으로 돌아갑니다.
  const waitingKey = state.kind === "waiting" ? state.incidentId : null;
  useEffect(() => {
    if (waitingKey === null) return;
    let stopped = false;
    const poll = async () => {
      const me = await phone.fetchMe();
      if (stopped || !me) return;
      if (me.helpRequest === null) return setState({ kind: "idle" });
      if (me.helpRequest.callResult === "ACCEPTED") return setState({ kind: "reported" });
      if (me.helpRequest.callResult === "FAILED") return setState({ kind: "callFailed" });
    };
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [waitingKey, phone]);

  // "취소했습니다"는 잠깐 보여 준 뒤 `RC-010`으로 돌아갑니다.
  useEffect(() => {
    if (state.kind !== "cancelled") return;
    const timer = setTimeout(() => setState({ kind: "idle" }), CANCELLED_SHOW_MS);
    return () => clearTimeout(timer);
  }, [state.kind]);

  // 앱을 열었을 때(또는 앞으로 돌아왔을 때) 이미 진행 중인 도움 요청이 있으면 이어서 보여 줍니다.
  const resume = useCallback(async () => {
    const me = await phone.fetchMe();
    if (!me?.helpRequest || !mounted.current) return;
    const help = me.helpRequest;
    lastIncident.current = help.incidentId;
    if (help.incidentId === dismissedIncident.current) return;
    setState((s) => {
      if (s.kind !== "idle") return s;
      if (help.cancelRemainingSec !== null && help.cancelRemainingSec > 0) return { kind: "countdown", incidentId: help.incidentId, remainingSec: help.cancelRemainingSec, cancelFailed: false };
      if (help.callResult === "ACCEPTED") return { kind: "reported" };
      if (help.callResult === "FAILED") return { kind: "callFailed" };
      return { kind: "waiting", incidentId: help.incidentId };
    });
  }, [phone]);

  useEffect(() => {
    void resume();
    const onVisible = () => {
      if (document.visibilityState === "visible") void resume();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [resume]);

  return { state, submit, cancel, dismiss };
}
