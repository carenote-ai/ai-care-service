// "상태 확인됨" → 확인 창 → `POST /incidents/{incidentId}/state-confirmations`의 흐름(명세 03 F-ESC-10, 05장 ST-020 "상태를 볼 수 없음", 11 확인 창, #1070).
//
// - 확인 창을 거치지 않고 보내지 않습니다. 창 문구는 명세 05장 11의 표 그대로입니다.
// - 풀 수 있는지는 서버가 정합니다. 이미 풀렸으면(`isConfirmed` 거짓) 그 사실을, 409(끝난 사건)·403·404면 까닭을 띠로 보이고 상세를 다시 받습니다.
// - 연결이 끊겼거나 서버 오류면 창 안에 실패 문구를 두고 다시 누를 수 있습니다. 서버는 이미 풀린 사건에 다시 보내도 상태를 바꾸지 않습니다.
// - 로그아웃·계정 전환으로 이 화면이 사라진 뒤 도착한 응답은 아무것도 바꾸지 않습니다.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isInaccessible } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { useIncidentCache } from "./queries.js";

export const STATE_CONFIRM_TEXT = "전화나 방문으로 상태를 확인했습니까? 119 자동 신고를 멈춥니다";
const DONE_TEXT = "상태 확인으로 기록했습니다. 119 자동 신고를 멈췄습니다.";
const ALREADY_TEXT = "이미 상태를 볼 수 없음이 풀린 사건입니다.";
const CLOSED_TEXT = "이미 끝난 사건입니다.";
const FORBIDDEN_TEXT = "이 사건에 조치할 수 있는 담당자가 아니어서 기록하지 않았습니다.";
const FAILED_TEXT = "기록하지 못했습니다. 다시 시도해 주세요.";

export interface StateConfirmNotice {
  tone: "success" | "info" | "warning";
  text: string;
}

export interface StateConfirmFlow {
  /** "상태 확인됨"을 눌렀을 때: 확인 창을 엽니다. */
  start(): void;
  dialog: { busy: boolean; message: string | null; confirm(): void; cancel(): void } | null;
  notice: StateConfirmNotice | null;
}

export function useStateConfirmFlow(accountId: string, incidentId: string): StateConfirmFlow {
  const { api } = useServices();
  const cache = useIncidentCache(accountId, incidentId);
  const [state, setState] = useState<{ open: boolean; busy: boolean; message: string | null; notice: StateConfirmNotice | null }>({ open: false, busy: false, message: null, notice: null });
  const busyRef = useRef(false);
  const alive = useRef(true);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const start = useCallback(() => {
    if (busyRef.current) return;
    setState({ open: true, busy: false, message: null, notice: null });
  }, []);

  const cancel = useCallback(() => {
    if (busyRef.current) return;
    setState((s) => ({ ...s, open: false, message: null }));
  }, []);

  const confirm = useCallback(() => {
    if (busyRef.current) return;
    busyRef.current = true;
    const startedFor = accountId;
    const stillHere = () => alive.current && accountRef.current === startedFor;
    setState((s) => ({ ...s, busy: true, message: null }));
    void (async () => {
      try {
        const result = await api.confirmIncidentState(incidentId);
        busyRef.current = false;
        if (!stillHere()) return;
        void cache.refetch();
        setState({ open: false, busy: false, message: null, notice: result.isConfirmed ? { tone: "success", text: DONE_TEXT } : { tone: "info", text: ALREADY_TEXT } });
      } catch (error) {
        busyRef.current = false;
        if (!stillHere()) return;
        if (error instanceof ApiError && (error.status === 409 || isInaccessible(error))) {
          void cache.refetch();
          setState({ open: false, busy: false, message: null, notice: { tone: "warning", text: error.status === 409 ? CLOSED_TEXT : FORBIDDEN_TEXT } });
          return;
        }
        setState((s) => ({ ...s, busy: false, message: FAILED_TEXT }));
      }
    })();
  }, [api, accountId, incidentId, cache]);

  return {
    start,
    dialog: state.open ? { busy: state.busy, message: state.message, confirm, cancel } : null,
    notice: state.notice,
  };
}
