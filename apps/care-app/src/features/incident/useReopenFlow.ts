// "오탐 취소" → 확인 창 → 다시 열기의 흐름(명세 03 F-INC-09, 05장 ST-031, 11 확인 창 `ST-031` 오탐 취소).
//
// - 확인 창을 거치지 않고 보내지 않습니다. 창 문구는 명세 05장 11의 표 그대로입니다.
// - 다시 열 수 있는지와 시간은 서버가 정합니다. 409·403·404면 창을 닫고 까닭을 띠로 보이며, 상세를 다시 받아 버튼을 서버 판단대로 바꿉니다.
// - 연결이 끊겼거나 서버 오류면 창 안에 실패 문구를 두고 다시 누를 수 있습니다. 서버가 같은 사건을 두 번 다시 열지 않으므로(이미 다시 열었으면 409) 다시 눌러도 새 사건은 하나입니다.
// - 다시 열리면 새 사건 화면으로 옮겨 갑니다. 로그아웃·계정 전환으로 이 화면이 사라진 뒤 도착한 응답은 아무것도 바꾸지 않습니다.
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError, isInaccessible } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import { useIncidentCache } from "./queries.js";
import type { FlowNotice } from "./useActionFlow.js";

export const REOPEN_CONFIRM_TEXT = "새 사건으로 다시 엽니다. 알림 체인이 1차부터 다시 시작됩니다";
const FAILED_TEXT = "다시 열지 못했습니다. 다시 시도해 주세요.";
const REFUSED_TEXT = "오탐 취소를 할 수 없습니다. 시간이 지났거나, 이미 다시 열었거나, 이 대상자에게 진행 중인 사건이 있습니다.";
const FORBIDDEN_TEXT = "이 사건에 조치할 수 있는 담당자가 아니어서 다시 열지 않았습니다.";

export interface ReopenFlow {
  /** "오탐 취소"를 눌렀을 때: 확인 창을 엽니다. */
  start(): void;
  dialog: { busy: boolean; message: string | null; confirm(): void; cancel(): void } | null;
  notice: FlowNotice | null;
}

export function useReopenFlow(accountId: string, incidentId: string): ReopenFlow {
  const { api } = useServices();
  const navigate = useNavigate();
  const cache = useIncidentCache(accountId, incidentId);
  const [state, setState] = useState<{ open: boolean; busy: boolean; message: string | null; notice: FlowNotice | null }>({ open: false, busy: false, message: null, notice: null });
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
        const result = await api.reopenIncident(incidentId);
        busyRef.current = false;
        if (!stillHere()) return;
        setState({ open: false, busy: false, message: null, notice: null });
        void cache.refetch();
        navigate(ROUTES.incident(result.incidentId));
      } catch (error) {
        busyRef.current = false;
        if (!stillHere()) return;
        if (error instanceof ApiError && (error.status === 409 || isInaccessible(error))) {
          void cache.refetch();
          setState({ open: false, busy: false, message: null, notice: { tone: "warning", text: error.status === 409 ? REFUSED_TEXT : FORBIDDEN_TEXT } });
          return;
        }
        setState((s) => ({ ...s, busy: false, message: FAILED_TEXT }));
      }
    })();
  }, [api, accountId, incidentId, cache, navigate]);

  return {
    start,
    dialog: state.open ? { busy: state.busy, message: state.message, confirm, cancel } : null,
    notice: state.notice,
  };
}
