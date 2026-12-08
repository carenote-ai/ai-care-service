import { FcmNotificationData, type IncidentStatus } from "@ai-care/contracts";
import { EmergencyBand, NoticeStrip } from "@ai-care/ui";
import { useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { createSeenNotifications, type SeenNotifications } from "../../push/index.js";
import type { IncidentUpdate } from "../../realtime/index.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import { EmergencyControlsContext, type EmergencyControls } from "./EmergencyContext.js";
import { EmergencyWindow } from "./EmergencyWindow.js";
import { ACTIVE_STATUSES, isActiveStatus, type EmergencyCard } from "./order.js";

interface State {
  cards: EmergencyCard[];
  /** 긴급 창이 떠 있는지 */
  open: boolean;
  /** "진행 중 사건 n건" 배너를 보일지. "나중에"를 눌렀거나 창 없이 카드가 더해졌을 때 */
  banner: boolean;
  /** 일반 푸시를 알리는 위쪽 띠 */
  notice: boolean;
  /** "확인하기"로 사건 화면(ST-020·GD-020)에 가 있는 동안의 사건 */
  viewing: string | null;
}

type Action =
  | { type: "put"; card: EmergencyCard; alert: boolean }
  | { type: "remove"; incidentId: string }
  | { type: "later" }
  | { type: "reopen" }
  | { type: "view"; incidentId: string }
  | { type: "returned" }
  | { type: "notice"; on: boolean };

const INITIAL: State = { cards: [], open: false, banner: false, notice: false, viewing: null };

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "put": {
      const exists = state.cards.some((c) => c.incidentId === action.card.incidentId);
      // 상세가 없는 카드(다시 받는 중이거나 받지 못함)는 앞서 받은 상세를 지우지 않습니다. 이름·순서가 깜빡이거나 사라지지 않게 합니다.
      const merge = (prev: EmergencyCard): EmergencyCard =>
        action.card.detail === null && prev.detail !== null ? { ...prev, failed: action.card.failed } : action.card;
      const cards = exists
        ? state.cards.map((c) => (c.incidentId === action.card.incidentId ? merge(c) : c))
        : [...state.cards, action.card];
      // 알려야 하는 사건이면 창을 열고(닫아 둔 창도 다시), 아니면 열려 있는 창은 그대로 두고 닫혀 있으면 배너로 남깁니다.
      if (action.alert) return { ...state, cards, open: true, banner: false };
      return { ...state, cards, banner: state.open ? state.banner : exists ? state.banner : true };
    }
    case "remove": {
      const cards = state.cards.filter((c) => c.incidentId !== action.incidentId);
      if (cards.length === 0) return { ...state, cards, open: false, banner: false, viewing: null };
      return { ...state, cards };
    }
    case "later":
      return { ...state, open: false, banner: state.cards.length > 0 };
    case "reopen":
      return { ...state, open: true, banner: false };
    case "view":
      return { ...state, open: false, banner: false, viewing: action.incidentId };
    case "returned": {
      const others = state.cards.filter((c) => c.incidentId !== state.viewing);
      return { ...state, viewing: null, open: others.length > 0, banner: false };
    }
    case "notice":
      return { ...state, notice: action.on };
  }
}

export interface EmergencyProviderProps {
  /** 사건을 볼 수 있는 계정(활성 담당자·보호자)일 때만 연결합니다. */
  enabled: boolean;
  isGuardian: boolean;
  children: ReactNode;
  seenNotifications?: SeenNotifications;
}

/**
 * 앱이 켜져 있는 동안의 긴급 알림(명세 05장 ST-010, 03 F-NTF-02, 02 F-OPS-07).
 * - 사용자 WebSocket의 `INCIDENT_UPDATED`와 앱이 켜져 있을 때 받는 푸시(FCM 형식)로 사건을 알게 됩니다.
 * - 새 사건이면 소리·진동과 함께 창을 띄우고, 사건 상세(`GET /incidents/{id}`)로 카드를 채웁니다. 상세를 못 받아도 카드는 만듭니다.
 * - 이 컴포넌트는 로그인한 화면 안에서만 그려지므로 로그아웃하면 카드·배너·연결이 함께 사라집니다.
 * - 열람(READ)·도착(DELIVERED) 보고는 하지 않습니다(#127·#131).
 * - 알림은 연결이 끊긴 사이에는 오지 않으므로, 연결될 때 한 번과 사용자 WebSocket이 (다시) 인증될 때마다 진행 중 사건 목록(`GET /incidents`)과
 *   카드를 맞춥니다(명세 03 F-NTF-02 7번, #240). 앱을 열 때 이미 있던 사건은 소리·창 없이 카드와 배너로, 그 뒤 처음 보는 사건은 끊긴 사이
 *   생긴 것으로 보고 소리와 함께 창으로 알립니다.
 */
export function EmergencyProvider({ enabled, isGuardian, children, seenNotifications }: EmergencyProviderProps) {
  const { api, realtime, push, feedback } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [state, dispatch] = useReducer(reduce, INITIAL);
  const seen = useMemo(() => seenNotifications ?? createSeenNotifications(), [seenNotifications]);

  const mounted = useRef(true);
  /** 이 기기가 알고 있는 진행 중 사건 */
  const known = useRef(new Set<string>());
  /** 사건마다 가장 최근에 받은 상태: 끝났다는 알림이 상세 응답보다 먼저 와도 카드를 되살리지 않으려고 */
  const latestStatus = useRef(new Map<string, IncidentStatus>());
  /** 사건마다 가장 최근 상세 요청 번호: 오래된 응답이 새 응답을 덮지 않게 */
  const latestRequest = useRef(new Map<string, number>());
  const requestSeq = useRef(0);
  /** 맞추기 요청 번호와 이미 반영한 가장 큰 번호: 먼저 보낸 요청의 응답이 나중에 와서 더 새 목록을 덮지 않게 */
  const syncSeq = useRef(0);
  const appliedSync = useRef(0);
  /** 한 번이라도 목록을 받아 맞췄는지. 처음 맞춘 목록의 사건은 "앱을 열 때 이미 있던 사건"으로 소리 없이 알립니다. */
  const baselined = useRef(false);
  /** 알림(`INCIDENT_UPDATED`·푸시)을 받은 순서: 목록 요청을 보낸 뒤에 알림이 온 사건은 늦게 온 목록이 아니라 그 알림을 따르려고 */
  const eventClock = useRef(0);
  const lastEvent = useRef(new Map<string, number>());
  /** 연결(구독)이 바뀔 때마다 올립니다. 로그아웃·계정 전환·연결 해제 뒤에 도착한 맞추기 응답을 버리려고 */
  const generation = useRef(0);
  const arrived = useRef(false);
  /** 푸시로 받은 알림 ID. "확인하기"로 사건 화면에 들어갈 때 넘겨, 화면이 열람(READ)을 그 알림으로 보고하게 합니다(명세 03 F-NTF-03). */
  const notificationIds = useRef(new Map<string, string>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (incidentId: string, alert: boolean) => {
      const request = ++requestSeq.current;
      latestRequest.current.set(incidentId, request);
      // 상세를 기다리는 동안에도 카드를 먼저 놓아 알림을 놓치지 않게 합니다(이미 있는 카드의 내용은 그대로 둠).
      dispatch({ type: "put", card: { incidentId, detail: null }, alert });
      const current = () => mounted.current && latestRequest.current.get(incidentId) === request;
      const stillActive = () => {
        const status = latestStatus.current.get(incidentId);
        return status === undefined || isActiveStatus(status);
      };
      try {
        const detail = await api.getIncident(incidentId);
        if (!current() || !stillActive()) return;
        if (!isActiveStatus(detail.status)) {
          known.current.delete(incidentId);
          dispatch({ type: "remove", incidentId });
          return;
        }
        dispatch({ type: "put", card: { incidentId, detail }, alert: false });
      } catch {
        if (!current() || !stillActive()) return;
        dispatch({ type: "put", card: { incidentId, detail: null, failed: true }, alert: false });
      }
    },
    [api],
  );

  const onIncidentUpdated = useCallback(
    (update: IncidentUpdate) => {
      const { incidentId, status, isNew } = update;
      lastEvent.current.set(incidentId, ++eventClock.current);
      latestStatus.current.set(incidentId, status);
      if (!isActiveStatus(status)) {
        known.current.delete(incidentId);
        latestRequest.current.delete(incidentId);
        dispatch({ type: "remove", incidentId });
        return;
      }
      const alreadyKnown = known.current.has(incidentId);
      known.current.add(incidentId);
      // 새 사건이고 이 기기가 처음 알면 소리와 함께 창을 띄웁니다. 처음 알지만 새 사건이 아니면(예: 2차로 넘어와 처음 받음)
      // 소리 없이 카드를 더하고 배너로 알립니다.
      const alert = isNew && !alreadyKnown;
      if (alert) feedback.alert();
      void load(incidentId, alert);
    },
    [feedback, load],
  );

  const onPush = useCallback(
    (data: unknown) => {
      const parsed = FcmNotificationData.safeParse(data);
      if (!parsed.success) return;
      const { notificationId, channel, incidentId } = parsed.data;
      // 같은 알림 ID는 한 번만 표시합니다(명세 03 F-NTF-02 5번).
      if (!seen.markIfNew(notificationId)) return;
      if (channel === "GENERAL") {
        // 일반 푸시는 고정 문구의 위쪽 띠로만 보입니다. 이름이 든 문구는 알림함에서 조회합니다(06장 6).
        dispatch({ type: "notice", on: true });
        return;
      }
      if (!incidentId) return;
      notificationIds.current.set(incidentId, notificationId);
      lastEvent.current.set(incidentId, ++eventClock.current);
      // 같은 사건을 WebSocket(`INCIDENT_UPDATED`)이 먼저 알렸으면 소리·창은 그때 냈으므로 다시 내지 않습니다(#125, 소리가 두 번 나지 않게).
      const alreadyKnown = known.current.has(incidentId);
      known.current.add(incidentId);
      latestStatus.current.delete(incidentId);
      if (!alreadyKnown) feedback.alert();
      void load(incidentId, !alreadyKnown);
    },
    [feedback, load, seen],
  );

  /**
   * 진행 중 사건 목록을 받아 카드와 맞춥니다(#240). 실패하면 아무것도 바꾸지 않고 다음 인증 때 다시 맞춥니다.
   * - 목록에 있고 카드가 없으면 카드를 더합니다: 처음 맞출 때는 소리·창 없이(배너), 그 뒤에는 소리와 창으로.
   * - 카드가 있는데 목록에 없으면 끝난 것으로 보고 뺍니다.
   * - 목록 요청을 보낸 뒤 알림을 받은 사건은 건드리지 않습니다(그 알림이 더 새롭습니다).
   */
  const resync = useCallback(async () => {
    const mine = generation.current;
    const seq = ++syncSeq.current;
    const sentAt = ++eventClock.current;
    let items: Awaited<ReturnType<typeof api.listAllIncidents>>;
    try {
      items = await api.listAllIncidents({ status: ACTIVE_STATUSES });
    } catch {
      return;
    }
    if (!mounted.current || generation.current !== mine || seq < appliedSync.current) return;
    appliedSync.current = seq;
    const fresh = (incidentId: string) => (lastEvent.current.get(incidentId) ?? 0) > sentAt;
    const opening = !baselined.current;
    baselined.current = true;

    const listed = new Set<string>();
    let alert = false;
    for (const item of items) {
      if (!isActiveStatus(item.status)) continue;
      listed.add(item.id);
      if (fresh(item.id)) continue;
      latestStatus.current.set(item.id, item.status);
      const unknown = !known.current.has(item.id);
      known.current.add(item.id);
      const loud = unknown && !opening;
      if (loud) alert = true;
      void load(item.id, loud);
    }
    for (const incidentId of [...known.current]) {
      if (listed.has(incidentId) || fresh(incidentId)) continue;
      known.current.delete(incidentId);
      latestStatus.current.delete(incidentId);
      latestRequest.current.delete(incidentId);
      dispatch({ type: "remove", incidentId });
    }
    if (alert) feedback.alert();
  }, [api, feedback, load]);

  useEffect(() => {
    if (!enabled) return;
    const mine = ++generation.current;
    const offRealtime = realtime.subscribe(onIncidentUpdated);
    const offPush = push.subscribe(onPush);
    const offAuthenticated = realtime.onAuthenticated(() => void resync());
    void resync();
    return () => {
      offRealtime();
      offPush();
      offAuthenticated();
      if (generation.current === mine) generation.current += 1;
    };
  }, [enabled, realtime, push, onIncidentUpdated, onPush, resync]);

  const incidentPath = useCallback((id: string) => (isGuardian ? ROUTES.guardianIncident(id) : ROUTES.incident(id)), [isGuardian]);

  const confirm = useCallback(
    (incidentId: string) => {
      // 이미 그 사건 화면에 있으면(보던 사건의 확인하기) 같은 주소를 다시 쌓지 않고 도착한 것으로 둡니다. 그래야 떠날 때 창이 돌아옵니다.
      const path = incidentPath(incidentId);
      const already = location.pathname === path;
      arrived.current = already;
      dispatch({ type: "view", incidentId });
      const notificationId = notificationIds.current.get(incidentId);
      if (!already) navigate(path, notificationId ? { state: { notificationId } } : undefined);
    },
    [incidentPath, navigate, location.pathname],
  );

  // 사건 화면에서 뒤로 가면, 진행 중인 사건이 더 있을 때 창으로 돌아옵니다(명세 05장 ST-010).
  const { viewing } = state;
  useEffect(() => {
    if (!viewing) return;
    if (location.pathname === incidentPath(viewing)) arrived.current = true;
    else if (arrived.current) {
      arrived.current = false;
      dispatch({ type: "returned" });
    }
  }, [viewing, location.pathname, incidentPath]);

  const controls = useMemo<EmergencyControls>(
    () => ({ activeIncidentIds: state.cards.map((c) => c.incidentId), showWindow: () => dispatch({ type: "reopen" }) }),
    [state.cards],
  );

  return (
    <EmergencyControlsContext.Provider value={controls}>
      {state.notice ? (
        <NoticeStrip label="일반 알림" onClose={() => dispatch({ type: "notice", on: false })}>
          새 알림이 있습니다
        </NoticeStrip>
      ) : null}
      {state.banner && !state.open && state.cards.length > 0 ? (
        <EmergencyBand sticky onClick={() => dispatch({ type: "reopen" })}>
          진행 중 사건 {state.cards.length}건
        </EmergencyBand>
      ) : null}
      {children}
      <EmergencyWindow
        open={state.open}
        cards={state.cards}
        isGuardian={isGuardian}
        onConfirm={confirm}
        onLater={() => dispatch({ type: "later" })}
      />
    </EmergencyControlsContext.Provider>
  );
}
