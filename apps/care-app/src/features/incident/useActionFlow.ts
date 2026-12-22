// 조치 버튼 → 확인 창(`ST-021`) → 저장의 흐름(명세 03 F-INC-03, 05장 ST-020·ST-021, 01장 10 "실패한 저장").
//
// - 요청 ID는 버튼을 눌러 확인 창을 열 때 한 번 만들고, 같은 창에서 다시 보낼 때도 그대로 씁니다. 창을 새로 열면 새로 만듭니다.
// - 확인 창을 거치지 않고 저장하지 않습니다. 저장에 실패해 창을 닫았을 때 화면 위쪽 띠의 "재시도"는 같은 확인 창을 같은 요청 ID로 다시 엽니다.
// - 권한과 상태는 서버가 판단합니다. 409는 응답의 현재 상태로, 403·404(배정 없음)는 서버의 판단으로 화면을 바꿉니다.
// - 계정 경계: 로그아웃·계정 전환으로 이 화면이 사라지면(또는 계정이 바뀌면) 늦게 도착한 응답은 아무것도 바꾸지 않습니다.
import { IncidentStatus } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isInaccessible, type ChosenCloseMethod } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { buildActionRequest, canConfirm, newRequestId, type ConfirmDraft } from "./actionConfirm.js";
import { useIncidentCache } from "./queries.js";
import { ACTION_LABEL, type ActionButtonKey } from "./view.js";

export type FlowPhase = "editing" | "saving" | "failed" | "rejected";

export interface FlowNotice {
  tone: "warning" | "danger";
  text: string;
}

interface FlowState {
  draft: ConfirmDraft | null;
  /** 확인 창이 열려 있는지 */
  open: boolean;
  phase: FlowPhase;
  /** 창 안에 보일 실패 문구 */
  message: string | null;
  notice: FlowNotice | null;
}

const IDLE: FlowState = { draft: null, open: false, phase: "editing", message: null, notice: null };

const SAVE_FAILED_TEXT = "저장하지 못했습니다. 알림은 계속 이어지고 있습니다. 다시 시도해 주세요.";
const REJECTED_TEXT = "저장 요청이 올바르지 않습니다. 종료 수단을 고른 뒤 다시 확인해 주세요.";

export interface ActionFlow {
  /** 조치 버튼을 눌렀을 때: 새 요청 ID로 확인 창을 엽니다. */
  select(key: ActionButtonKey): void;
  /** 확인 창 없이 정해진 종료 수단으로 바로 저장합니다(누움 확인 형태의 "정상"·"방문 필요", F-INC-08). 실패하면 위쪽 띠의 재시도로 확인 창을 엽니다. */
  sendNow(key: ActionButtonKey, closeMethod: ChosenCloseMethod): void;
  /** 열려 있는 확인 창. 없으면 `null` */
  dialog: {
    key: ActionButtonKey;
    closeMethod: ChosenCloseMethod | null;
    memo: string;
    phase: FlowPhase;
    message: string | null;
    isConfirmable: boolean;
    setCloseMethod(method: ChosenCloseMethod): void;
    setMemo(memo: string): void;
    confirm(): void;
    cancel(): void;
  } | null;
  /** 저장에 실패해 창을 닫은 뒤 화면 위쪽에 보이는 "저장하지 못했습니다" 띠 */
  failure: { text: string; retry(): void } | null;
  /** 서버가 정한 현재 상태로 화면을 바꾼 까닭 등 */
  notice: FlowNotice | null;
}

export function useActionFlow(accountId: string, incidentId: string, actorName: string): ActionFlow {
  const { api } = useServices();
  const cache = useIncidentCache(accountId, incidentId);
  const [state, setState] = useState<FlowState>(IDLE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const alive = useRef(true);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const select = useCallback((key: ActionButtonKey) => {
    // 저장 중에는 창이 앞을 막고 있어 눌릴 수 없지만, 눌리더라도 진행 중인 저장을 건드리지 않습니다.
    if (stateRef.current.phase === "saving") return;
    setState({ draft: { key, requestId: newRequestId(), closeMethod: null, memo: "" }, open: true, phase: "editing", message: null, notice: null });
  }, []);

  const patchDraft = useCallback((change: Partial<ConfirmDraft>) => {
    setState((s) => (s.draft ? { ...s, draft: { ...s.draft, ...change } } : s));
  }, []);

  const send = useCallback((draft: ConfirmDraft, phase: FlowPhase) => {
    // 400(입력이 틀림)은 서버가 기록하지 않았으므로, 고친 내용을 보낼 때 요청 ID를 새로 만듭니다.
    const sending = phase === "rejected" ? { ...draft, requestId: newRequestId() } : draft;
    const requestId = sending.requestId;
    const startedFor = accountId;
    setState((s) => ({ ...s, draft: sending, phase: "saving", message: null }));
    const stillHere = () => alive.current && accountRef.current === startedFor && stateRef.current.draft?.requestId === requestId;

    void (async () => {
      try {
        const result = await api.recordAction(incidentId, buildActionRequest(sending));
        if (!stillHere()) return;
        // 저장되었습니다: 서버가 돌려준 결과로 화면을 먼저 바꾸고(버튼이 다시 눌리지 않게), 이어서 상세를 다시 받습니다.
        if (result.action.actionType === "ESCALATE_CHAIN") {
          // 사건은 끝나지 않고 낙상 체인이 됩니다. 조치 결과가 아니라서 `action`은 두고, 새 마감은 다시 받는 상세가 채웁니다.
          cache.update((detail) => ({ ...detail, escalationMode: "CHAIN", chain: { ...detail.chain, timer: "ACTION", dueAt: null } }));
        } else {
          cache.update((detail) => ({
            ...detail,
            status: result.status,
            chain: { ...detail.chain, timer: null, dueAt: null },
            action: { ...result.action, actedByName: actorName },
          }));
        }
        void cache.refetch();
        setState(IDLE);
      } catch (error) {
        if (!stillHere()) return;
        if (error instanceof ApiError && error.status === 409) {
          const current = IncidentStatus.safeParse((error.details as { status?: unknown } | null)?.status);
          if (current.success) cache.update((detail) => ({ ...detail, status: current.data }));
          void cache.refetch();
          setState({ ...IDLE, notice: { tone: "warning", text: "이미 끝난 사건이라 저장하지 않았습니다. 현재 상태로 화면을 바꿨습니다." } });
          return;
        }
        if (error instanceof ApiError && isInaccessible(error)) {
          void cache.refetch();
          const text =
            error.status === 403 && sending.key === "ESCALATE_CHAIN"
              ? "이미 낙상 체인으로 넘어갔거나 전환할 수 없는 상태라 저장하지 않았습니다. 현재 상태로 화면을 바꿨습니다."
              : "이 사건에 조치할 수 있는 담당자가 아니어서 저장하지 않았습니다.";
          setState({ ...IDLE, notice: { tone: "danger", text } });
          return;
        }
        if (error instanceof ApiError && error.status === 400) {
          setState((s) => ({ ...s, phase: "rejected", message: REJECTED_TEXT }));
          return;
        }
        // 연결이 끊겼거나 서버 오류: 같은 요청 ID로 다시 보낼 수 있습니다. 체인은 계속됩니다.
        setState((s) => ({ ...s, phase: "failed", message: SAVE_FAILED_TEXT }));
      }
    })();
  }, [api, accountId, incidentId, cache, actorName]);

  const confirm = useCallback(() => {
    const { draft, phase } = stateRef.current;
    if (!draft || phase === "saving" || !canConfirm(draft.key, draft.closeMethod)) return;
    send(draft, phase);
  }, [send]);

  const sendNow = useCallback(
    (key: ActionButtonKey, closeMethod: ChosenCloseMethod) => {
      if (stateRef.current.phase === "saving") return;
      send({ key, requestId: newRequestId(), closeMethod, memo: "" }, "editing");
    },
    [send],
  );

  const cancel = useCallback(() => {
    const { phase } = stateRef.current;
    if (phase === "saving") return;
    // 저장하지 못한 채 닫으면 요청을 지우지 않고 위쪽 띠로 남깁니다(재시도는 같은 요청 ID). 그 밖에는 아무것도 남기지 않습니다.
    setState((s) => (s.phase === "failed" ? { ...s, open: false } : IDLE));
  }, []);

  const retryFailure = useCallback(() => {
    setState((s) => (s.draft ? { ...s, open: true, message: SAVE_FAILED_TEXT } : s));
  }, []);

  const { draft } = state;
  return {
    select,
    sendNow,
    dialog:
      draft && state.open
        ? {
            key: draft.key,
            closeMethod: draft.closeMethod,
            memo: draft.memo,
            phase: state.phase,
            message: state.message,
            isConfirmable: canConfirm(draft.key, draft.closeMethod),
            setCloseMethod: (closeMethod) => patchDraft({ closeMethod }),
            setMemo: (memo) => patchDraft({ memo }),
            confirm,
            cancel,
          }
        : null,
    failure:
      draft && !state.open && state.phase === "failed"
        ? { text: `저장하지 못했습니다(${draft.key === "CLOSE_RECOVERY" ? "확인하고 끝내기" : draft.key === "FINISH_HELP" ? "끝내기" : ACTION_LABEL[buildActionRequest(draft).actionType]})`, retry: retryFailure }
        : null,
    notice: state.notice,
  };
}
