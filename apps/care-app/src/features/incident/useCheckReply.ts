// 닫은 뒤 확인(F-INC-10)과 출동 뒤 도착 확인(F-INC-11)의 답을 보내는 흐름(이슈 #136, 서버 #135).
//
// - 화면은 알림을 눌러 들어온 알림 종류(라우터 상태 `notificationType`)로 답하는 버튼을 엽니다. 사건 상세에는 "내가 이 확인 요청을 받았는지"가 없기 때문입니다.
// - 답할 수 있는지와 시간은 서버가 정합니다. 409(`INCIDENT_CHECK_NOT_PENDING`)·403·404면 까닭을 띠로 보이고 상세를 다시 받으며, 버튼을 거둡니다.
// - 연결이 끊겼거나 서버 오류면 "저장하지 못했습니다"와 재시도를 보입니다. 닫은 뒤 확인은 같은 요청 ID로 다시 보내 "119 신고"가 두 번 접수되지 않습니다.
// - "오탐 맞음"은 확인 창(명세 05장 11)을 거쳐야 보냅니다. 창을 닫거나 화면을 떠나는 것은 답이 아닙니다(이슈 #136 하지 말 것).
// - 로그아웃·계정 전환으로 이 화면이 사라진 뒤 도착한 응답은 아무것도 바꾸지 않습니다.
import type { CloseCheckReply, DispatchCheckReply, NotificationType } from "@ai-care/contracts";
import { formatKstTime } from "@ai-care/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isInaccessible } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { newRequestId } from "./actionConfirm.js";
import { useIncidentCache } from "./queries.js";

/** 결과 분류 영역(결과 입력, #160)을 감싼 요소의 ID. "도착함" 뒤에 이 영역으로 옮겨 갑니다. */
export const OUTCOME_ANCHOR_ID = "incident-outcome";

export const CONFIRM_FALSE_TEXT = "오탐으로 확정합니다. 119에 신고하지 않습니다";
export const SAVE_FAILED_TEXT = "저장하지 못했습니다.";
const NOT_PENDING_TEXT = "지금은 답할 수 있는 확인 요청이 없습니다. 이미 답했거나 답할 시간이 지났습니다.";
const FORBIDDEN_TEXT = "이 확인 요청을 받은 담당자가 아니어서 보내지 않았습니다.";

export type CheckNotice = { tone: "info" | "warning"; text: string };

const CLOSE_CHECK_INITIAL = { busy: false, isClosed: false, dialog: null, notice: null, failed: null } as const;
const DISPATCH_CHECK_INITIAL = { busy: false, isClosed: false, notice: null, failed: null } as const;

/** 라우터 상태에서 알림 종류를 읽습니다. 형식이 맞지 않으면 `null`입니다. */
export function notificationTypeFrom(state: unknown): NotificationType | null {
  const value = (state as { notificationType?: unknown } | null)?.notificationType;
  return value === "INCIDENT_CLOSE_CHECK" || value === "DISPATCH_CHECK" ? value : null;
}

function useAlive(accountId: string) {
  const alive = useRef(true);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return useCallback((startedFor: string) => alive.current && accountRef.current === startedFor, []);
}

/** 보낸 뒤 다른 사건으로 옮겨 갔으면 응답이 지금 화면을 바꾸지 않게 합니다. */
function useCurrentIncident(incidentId: string) {
  const ref = useRef(incidentId);
  ref.current = incidentId;
  return useCallback((sentFor: string) => ref.current === sentFor, []);
}

/** 거절(409·403·404)이면 띠 문구, 다시 보내 볼 실패면 `null` */
function refusalText(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 409) return NOT_PENDING_TEXT;
  if (isInaccessible(error)) return FORBIDDEN_TEXT;
  return null;
}

export interface CloseCheckFlow {
  /** 답을 보내는 중이면 참(버튼을 막습니다) */
  busy: boolean;
  /** 답했거나 서버가 거절해 더 답할 것이 없으면 참(버튼을 거둡니다) */
  isClosed: boolean;
  notice: CheckNotice | null;
  failure: { text: string; onRetry: () => void } | null;
  /** "119 신고": `ST-021`과 같은 확인 창을 엽니다(F-INC-10 4번 "F-INC-03의 닫힌 사건 119", 05장 `ST-031`). */
  call119(): void;
  /** "오탐 맞음": 확인 창(05장 11)을 엽니다. */
  confirmFalse(): void;
  /** 열린 확인 창. `reply`가 확인하면 보낼 답입니다. */
  dialog: { reply: CloseCheckReply; busy: boolean; confirm(): void; cancel(): void } | null;
}

export function useCloseCheckFlow(accountId: string, incidentId: string): CloseCheckFlow {
  const { api } = useServices();
  const cache = useIncidentCache(accountId, incidentId);
  const stillHere = useAlive(accountId);
  const sameIncident = useCurrentIncident(incidentId);
  const [state, setState] = useState<{ busy: boolean; isClosed: boolean; dialog: CloseCheckReply | null; notice: CheckNotice | null; failed: CloseCheckReply | null }>(CLOSE_CHECK_INITIAL);
  const busyRef = useRef(false);
  /** 답마다 처음 만든 요청 ID. 재시도는 같은 ID로 보냅니다(서버가 처음 결과를 돌려줌). */
  const requestIds = useRef<Partial<Record<CloseCheckReply, string>>>({});
  // 같은 화면에서 다른 사건으로 옮겨 가면(이어진 새 사건 링크 등) 앞 사건의 창·띠·요청 ID를 버립니다.
  useEffect(() => {
    busyRef.current = false;
    requestIds.current = {};
    setState(CLOSE_CHECK_INITIAL);
  }, [incidentId]);

  const send = useCallback(
    (reply: CloseCheckReply) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const startedFor = accountId;
      const clientRequestId = (requestIds.current[reply] ??= newRequestId());
      setState((s) => ({ ...s, busy: true, failed: null }));
      void (async () => {
        try {
          await api.replyCloseCheck(incidentId, { clientRequestId, reply });
          busyRef.current = false;
          if (!stillHere(startedFor) || !sameIncident(incidentId)) return;
          const notice: CheckNotice = reply === "CALL_119" ? { tone: "info", text: "119 신고를 보냈습니다." } : { tone: "info", text: "오탐으로 확정했습니다. 119에 신고하지 않습니다." };
          setState({ busy: false, isClosed: true, dialog: null, notice, failed: null });
          void cache.refetch();
        } catch (error) {
          busyRef.current = false;
          if (!stillHere(startedFor) || !sameIncident(incidentId)) return;
          const refused = refusalText(error);
          if (refused) {
            setState({ busy: false, isClosed: true, dialog: null, notice: { tone: "warning", text: refused }, failed: null });
            void cache.refetch();
            return;
          }
          setState((s) => ({ ...s, busy: false, dialog: null, failed: reply }));
        }
      })();
    },
    [api, accountId, incidentId, cache, stillHere, sameIncident],
  );

  const failed = state.failed;
  return {
    busy: state.busy,
    isClosed: state.isClosed,
    notice: state.notice,
    failure: failed ? { text: SAVE_FAILED_TEXT, onRetry: () => send(failed) } : null,
    call119: () => {
      if (busyRef.current) return;
      setState((s) => ({ ...s, dialog: "CALL_119" }));
    },
    confirmFalse: () => {
      if (busyRef.current) return;
      setState((s) => ({ ...s, dialog: "CONFIRM_FALSE" }));
    },
    dialog: state.dialog
      ? {
          reply: state.dialog,
          busy: state.busy,
          confirm: () => send(state.dialog!),
          cancel: () => {
            if (busyRef.current) return;
            setState((s) => ({ ...s, dialog: null }));
          },
        }
      : null,
  };
}

export interface DispatchCheckFlow {
  busy: boolean;
  isClosed: boolean;
  notice: CheckNotice | null;
  failure: { text: string; onRetry: () => void } | null;
  reply(reply: DispatchCheckReply): void;
}

/**
 * 도착 확인의 답. "도착함"이면 `onArrived`로 결과 입력(결과 분류, #160)으로 옮겨 갑니다.
 * "가는 중"이면 서버가 정한 다시 물을 시각을, "못 감"이면 1·2차에게 알렸다는 것을 띠로 보입니다.
 */
export function useDispatchCheckFlow(accountId: string, incidentId: string, onArrived: () => void): DispatchCheckFlow {
  const { api } = useServices();
  const cache = useIncidentCache(accountId, incidentId);
  const stillHere = useAlive(accountId);
  const sameIncident = useCurrentIncident(incidentId);
  const [state, setState] = useState<{ busy: boolean; isClosed: boolean; notice: CheckNotice | null; failed: DispatchCheckReply | null }>(DISPATCH_CHECK_INITIAL);
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = false;
    setState(DISPATCH_CHECK_INITIAL);
  }, [incidentId]);
  const arrived = useRef(onArrived);
  arrived.current = onArrived;

  const send = useCallback(
    (reply: DispatchCheckReply) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const startedFor = accountId;
      setState((s) => ({ ...s, busy: true, failed: null }));
      void (async () => {
        try {
          const result = await api.replyDispatchCheck(incidentId, { reply });
          busyRef.current = false;
          if (!stillHere(startedFor) || !sameIncident(incidentId)) return;
          const notice: CheckNotice =
            reply === "ARRIVED"
              ? { tone: "info", text: "도착을 알렸습니다. 결과를 입력해 주세요." }
              : reply === "ON_THE_WAY"
                ? { tone: "info", text: result.nextCheckAt ? `가는 중으로 알렸습니다. ${formatKstTime(result.nextCheckAt)}에 다시 묻습니다.` : "가는 중으로 알렸습니다." }
                : { tone: "warning", text: "못 감으로 알렸습니다. 1·2차 담당자에게 알립니다." };
          setState({ busy: false, isClosed: true, notice, failed: null });
          void cache.refetch();
          if (reply === "ARRIVED") arrived.current();
        } catch (error) {
          busyRef.current = false;
          if (!stillHere(startedFor) || !sameIncident(incidentId)) return;
          const refused = refusalText(error);
          if (refused) {
            setState({ busy: false, isClosed: true, notice: { tone: "warning", text: refused }, failed: null });
            void cache.refetch();
            return;
          }
          setState((s) => ({ ...s, busy: false, failed: reply }));
        }
      })();
    },
    [api, accountId, incidentId, cache, stillHere, sameIncident],
  );

  const failed = state.failed;
  return {
    busy: state.busy,
    isClosed: state.isClosed,
    notice: state.notice,
    failure: failed ? { text: SAVE_FAILED_TEXT, onRetry: () => send(failed) } : null,
    reply: send,
  };
}
