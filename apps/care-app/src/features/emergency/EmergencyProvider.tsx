import { FcmNotificationData, type IncidentStatus } from "@ai-care/contracts";
import { EmergencyBand, NoticeStrip } from "@ai-care/ui";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { createSeenNotifications, OPEN_EMERGENCY_WINDOW, type SeenNotifications } from "../../push/index.js";
import type { IncidentUpdate } from "../../realtime/index.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import { EmergencyControlsContext, type EmergencyControls } from "./EmergencyContext.js";
import { EmergencyWindow, TYPE_LABEL } from "./EmergencyWindow.js";
import { ACTIVE_STATUSES, isActiveStatus, type EmergencyCard } from "./order.js";

interface State {
  cards: EmergencyCard[];
  /** 긴급 창이 떠 있는지 */
  open: boolean;
  /** 위쪽 사건 배너를 보일지. "나중에"를 눌렀거나 창 없이 카드가 더해졌을 때 */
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

/**
 * 상세(`GET /incidents/{id}`)를 받으며 소리·창을 정하는 방법.
 * - `NOW`: 받자마자 창을 엶(소리는 부르는 쪽이 냄). 보호자의 새 사건, 담당자에게 온 긴급 푸시
 * - `IF_MINE`: 담당자의 새 사건. 상세에 자기 체인 알림(`myNotification`)이 있거나 아직 체인 단계가 없으면(`chain.step`이 `null`,
 *   재확인 전 늦은 기록처럼 1·2차 모두에게 단계 없는 긴급 알림이 간 사건) 소리·창, 아니면 카드만 두고 기다림. 상세를 못 받으면 놓치지 않게 알림
 * - `ARM`: 담당자가 앱을 열 때 이미 있던 사건. 소리 없음. 자기 알림이 아직 없으면(또는 상세를 못 받으면) 기다림
 * - `SILENT`: 소리 없음. 다만 담당자가 기다리던 사건에 자기 알림이 생겼으면 그때 한 번 알림
 */
type Notify = "NOW" | "IF_MINE" | "ARM" | "SILENT";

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
 * - 도착(DELIVERED)은 네이티브 수신 서비스가 앱이 앞에 있을 때도 보고합니다(#127, `CareMessagingService`). 열람(READ)은 사건 화면이 보고합니다(`useReadReport`).
 * - 알림은 연결이 끊긴 사이에는 오지 않으므로, 연결될 때 한 번과 사용자 WebSocket이 (다시) 인증될 때마다 진행 중 사건 목록(`GET /incidents`)과
 *   카드를 맞춥니다(명세 03 F-NTF-02 7번, #240). 앱을 열 때 이미 있던 사건은 소리·창 없이 카드와 배너로, 그 뒤 처음 보는 사건은 끊긴 사이
 *   생긴 것으로 보고 소리와 함께 창으로 알립니다.
 * - 담당자는 자기에게 체인 알림이 간 사건만 소리·창으로 알립니다(명세 05장 ST-010, #405). 서버는 새 사건을 배정 담당자 모두에게
 *   알리므로(1차 단계의 2차 담당자 포함), 사건 상세의 `myNotification`(#314)이 있을 때만 알리고 없으면 카드·배너만 더한 뒤
 *   기다립니다. 그 뒤 갱신·긴급 푸시·맞추기로 자기 알림이 생기면 그때 한 번 알립니다. 보호자는 지금처럼 새 사건에서 바로 알립니다.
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
  /** 서버가 준 알림 문구(`GET /notifications/{id}`): 알림 ID별 본문. 화면에 떠 있는 동안만 들고 있고 저장하지 않습니다(이름이 든 문구, 명세 06장 6). */
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** 문구를 이미 부른(또는 부르는 중인) 알림 ID: 같은 알림을 두 번 부르지 않으려고 */
  const requestedTexts = useRef(new Set<string>());
  /** 담당자: 자기 체인 알림을 이미 소리·창으로 알렸거나, 앱을 열 때 이미 받아 있던 사건. 같은 사건에 소리를 두 번 내지 않으려고(#125, #405) */
  const notified = useRef(new Set<string>());
  /** 담당자: 알림 대상(새 사건 등)이지만 아직 자기 체인 알림이 없어 소리·창을 미룬 사건. 자기 알림이 생기면 그때 한 번 알립니다(#405). */
  const waiting = useRef(new Set<string>());
  /** 담당자: 앱을 열 때 이미 있던 사건으로, 상세를 받아 자기 알림이 이미 있는지(`notified`) 아직 없는지(`waiting`) 가를 사건. 요청이 밀려나도 남깁니다. */
  const arming = useRef(new Set<string>());
  /** 담당자: 새 사건인데 상세를 아직 한 번도 받지 못해 알릴지 정하지 못한 사건. 상세를 끝내 못 받으면 놓치지 않게 알립니다. 요청이 밀려나도 남깁니다. */
  const undecided = useRef(new Set<string>());

  /** 담당자: 앱을 열 때 이미 있던 사건의 분류가 끝나기 전에 새 알림(갱신·푸시)이 오면, 그 알림을 놓치지 않게 "기다리는 사건"으로 돌립니다. */
  const unarm = useCallback((incidentId: string) => {
    if (arming.current.delete(incidentId)) waiting.current.add(incidentId);
  }, []);

  const forget = useCallback((incidentId: string) => {
    known.current.delete(incidentId);
    notified.current.delete(incidentId);
    waiting.current.delete(incidentId);
    arming.current.delete(incidentId);
    undecided.current.delete(incidentId);
  }, []);

  /**
   * 담당자: 아직 알리지 않은 사건이면 알린 것으로 적고 참을 돌려줍니다. 이미 알렸으면 거짓(소리를 두 번 내지 않음).
   * `sound`가 거짓이면 소리는 부르는 쪽이 냅니다(맞추기에서 여러 사건을 소리 한 번으로 묶을 때).
   */
  const fire = useCallback(
    (incidentId: string, sound = true) => {
      waiting.current.delete(incidentId);
      undecided.current.delete(incidentId);
      if (notified.current.has(incidentId)) return false;
      notified.current.add(incidentId);
      if (sound) feedback.alert();
      return true;
    },
    [feedback],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** 상세를 받아 카드를 채웁니다. 담당자에게 이 호출로 소리·창을 알렸으면 참을 돌려줍니다. `sound`가 거짓이면 소리는 부르는 쪽이 냅니다. */
  const load = useCallback(
    async (incidentId: string, notify: Notify, sound = true): Promise<boolean> => {
      const request = ++requestSeq.current;
      latestRequest.current.set(incidentId, request);
      // 담당자의 새 사건은 상세를 받기 전부터 "자기 알림이 생기면 알릴 사건"으로 둡니다. 더 새 요청이 이 요청을 밀어내도 그 응답이 알립니다.
      if (notify === "IF_MINE") {
        waiting.current.add(incidentId);
        undecided.current.add(incidentId);
      }
      if (notify === "ARM") arming.current.add(incidentId);
      // 상세를 기다리는 동안에도 카드를 먼저 놓아 알림을 놓치지 않게 합니다(이미 있는 카드의 내용은 그대로 둠).
      dispatch({ type: "put", card: { incidentId, detail: null }, alert: notify === "NOW" });
      const current = () => mounted.current && latestRequest.current.get(incidentId) === request;
      const stillActive = () => {
        const status = latestStatus.current.get(incidentId);
        return status === undefined || isActiveStatus(status);
      };
      try {
        const detail = await api.getIncident(incidentId);
        if (!current() || !stillActive()) return false;
        if (!isActiveStatus(detail.status)) {
          forget(incidentId);
          dispatch({ type: "remove", incidentId });
          return false;
        }
        let alert = false;
        if (!isGuardian) {
          // 자기 체인 알림(`myNotification`)이 있는지로 소리·창을 정합니다(명세 05장 ST-010, #405).
          const mine = detail.myNotification != null;
          // 새 사건인데 아직 체인 단계가 없으면(재확인 전 늦은 기록) 1·2차 담당자 모두에게 단계 없는 긴급 알림(`INCIDENT_LATE_RECORD`)이 가고
          // `myNotification`은 `null`입니다. 이 경우는 지금처럼 알립니다(명세 05장 ST-010의 예외).
          const stepless = undecided.current.delete(incidentId) && detail.chain?.step == null;
          if (arming.current.delete(incidentId)) (mine ? notified : waiting).current.add(incidentId);
          else if ((mine || stepless) && waiting.current.has(incidentId)) alert = fire(incidentId, sound);
          else if (mine) notified.current.add(incidentId);
        }
        dispatch({ type: "put", card: { incidentId, detail }, alert });
        return alert;
      } catch {
        if (!current() || !stillActive()) return false;
        // 담당자의 새 사건인데 상세를 한 번도 못 받으면 자기 알림인지 모르지만, 놓치지 않게 지금처럼 알립니다(이 요청이 같은 사건의 앞 요청을 밀어낸 경우 포함).
        // 앱을 열 때 이미 있던 사건의 상세를 못 받으면, 나중에 자기 알림이 생길 때 알리도록 기다리는 사건으로 둡니다.
        const alert = !isGuardian && undecided.current.has(incidentId) ? fire(incidentId, sound) : false;
        if (!isGuardian) unarm(incidentId);
        dispatch({ type: "put", card: { incidentId, detail: null, failed: true }, alert });
        return alert;
      }
    },
    [api, isGuardian, fire, forget, unarm],
  );

  const onIncidentUpdated = useCallback(
    (update: IncidentUpdate) => {
      const { incidentId, status, isNew } = update;
      lastEvent.current.set(incidentId, ++eventClock.current);
      latestStatus.current.set(incidentId, status);
      if (!isActiveStatus(status)) {
        forget(incidentId);
        latestRequest.current.delete(incidentId);
        dispatch({ type: "remove", incidentId });
        return;
      }
      const alreadyKnown = known.current.has(incidentId);
      known.current.add(incidentId);
      // 새 사건이고 이 기기가 처음 알면 알립니다. 보호자는 바로 소리와 함께 창을, 담당자는 상세의 자기 알림을 보고 정합니다(#405).
      // 처음 알지만 새 사건이 아니면 소리 없이 카드를 더하고 배너로 알립니다. 이미 아는 사건의 갱신(예: 2차로 넘어감)은
      // 상세를 다시 받아, 담당자가 미뤄 둔 사건에 자기 알림이 생겼으면 그때 알립니다.
      const isNewHere = isNew && !alreadyKnown;
      if (isGuardian) {
        if (isNewHere) feedback.alert();
        void load(incidentId, isNewHere ? "NOW" : "SILENT");
        return;
      }
      if (!isNewHere) unarm(incidentId);
      void load(incidentId, isNewHere ? "IF_MINE" : "SILENT");
    },
    [feedback, load, isGuardian, forget, unarm],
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
      // 담당자에게 온 긴급 푸시는 자기 체인 알림이므로 상세를 기다리지 않습니다. 이미 알린 사건만 소리를 다시 내지 않고,
      // 카드만 더해 두고 미뤄 둔 사건(예: 1차 단계에 받은 2차 담당자)은 이때 처음 알립니다(#405).
      if (!isGuardian) arming.current.delete(incidentId);
      const alert = isGuardian ? !alreadyKnown : fire(incidentId);
      if (isGuardian && alert) feedback.alert();
      void load(incidentId, alert ? "NOW" : "SILENT");
    },
    [feedback, load, seen, isGuardian, fire],
  );

  /**
   * 진행 중 사건 목록을 받아 카드와 맞춥니다(#240). 실패하면 아무것도 바꾸지 않고 다음 인증 때 다시 맞춥니다.
   * - 목록에 있고 카드가 없으면 카드를 더합니다: 처음 맞출 때는 소리·창 없이(배너), 그 뒤에는 소리와 창으로(담당자는 자기 알림이 있을 때만, #405).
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
    const loads: Promise<boolean>[] = [];
    for (const item of items) {
      if (!isActiveStatus(item.status)) continue;
      listed.add(item.id);
      if (fresh(item.id)) continue;
      latestStatus.current.set(item.id, item.status);
      const unknown = !known.current.has(item.id);
      known.current.add(item.id);
      // 담당자는 상세의 자기 알림으로 정합니다(#405): 끊긴 사이 생긴 사건은 자기 알림이 있으면 알리고, 앱을 열 때 이미 있던 사건은
      // 소리 없이 두되 자기 알림이 아직 없으면 생길 때 알립니다. 이미 아는 사건도 다시 받아, 미뤄 둔 사건에 끊긴 사이 자기 알림이
      // 생겼으면 알립니다. 보호자는 지금처럼 끊긴 사이 생긴 사건을 한 번의 소리와 함께 창으로 알립니다.
      if (isGuardian) {
        const loud = unknown && !opening;
        if (loud) alert = true;
        void load(item.id, loud ? "NOW" : "SILENT");
      } else {
        // 소리는 상세를 모두 받은 뒤 한 번만 냅니다(끊긴 사이 생긴 사건이 여럿이어도 한 번, #240).
        loads.push(load(item.id, !unknown ? "SILENT" : opening ? "ARM" : "IF_MINE", false));
      }
    }
    for (const incidentId of [...known.current]) {
      if (listed.has(incidentId) || fresh(incidentId)) continue;
      forget(incidentId);
      latestStatus.current.delete(incidentId);
      latestRequest.current.delete(incidentId);
      dispatch({ type: "remove", incidentId });
    }
    if (alert) feedback.alert();
    if (loads.length === 0) return;
    const alerted = await Promise.all(loads);
    if (alerted.some(Boolean) && mounted.current && generation.current === mine) feedback.alert();
  }, [api, feedback, load, isGuardian, forget]);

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

  // 묶음 알림("긴급 사건 n건", #181)을 눌러 들어오면 홈으로 이동하며 창을 열라는 표시가 옵니다. 이동마다 한 번만 열고, 사건이 아직 없으면
  // 열린 채로 기다리다 카드가 생기면 보입니다.
  const openedBy = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || openedBy.current === location.key) return;
    if ((location.state as Record<string, unknown> | null)?.[OPEN_EMERGENCY_WINDOW] !== true) return;
    openedBy.current = location.key;
    dispatch({ type: "reopen" });
  }, [enabled, location.key, location.state]);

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

  /** 카드의 현재 알림 ID: 담당자는 사건 상세의 자기 체인 알림, 없으면 푸시로 받은 알림. 단계가 넘어가면 새 알림 ID가 되어 문구도 새로 받습니다. */
  const cardNotificationId = useCallback(
    (card: EmergencyCard) => card.detail?.myNotification?.id ?? notificationIds.current.get(card.incidentId) ?? null,
    [],
  );

  // 카드에 보일 알림 문구를 서버에서 받습니다. 받지 못하면 카드는 앱의 기본 글자만 보이고, 알림 처리는 막지 않습니다.
  useEffect(() => {
    if (!enabled) return;
    for (const card of state.cards) {
      const id = cardNotificationId(card);
      if (!id || requestedTexts.current.has(id)) continue;
      requestedTexts.current.add(id);
      api.getNotificationContent(id).then(
        (content) => {
          if (!mounted.current) return;
          setTexts((prev) => new Map(prev).set(id, content.body));
        },
        () => requestedTexts.current.delete(id),
      );
    }
  }, [enabled, state.cards, api, cardNotificationId]);

  /** 끝나서 카드에서 빠진 사건의 문구는 버립니다. */
  useEffect(() => {
    const live = new Set(state.cards.map(cardNotificationId).filter((id): id is string => id !== null));
    setTexts((prev) => {
      const next = new Map([...prev].filter(([id]) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
    for (const id of requestedTexts.current) if (!live.has(id)) requestedTexts.current.delete(id);
  }, [state.cards, cardNotificationId]);

  const messages = useMemo(() => {
    const byIncident = new Map<string, string>();
    for (const card of state.cards) {
      const id = cardNotificationId(card);
      const text = id ? texts.get(id) : undefined;
      if (text) byIncident.set(card.incidentId, text);
    }
    return byIncident;
  }, [state.cards, texts, cardNotificationId]);

  const controls = useMemo<EmergencyControls>(
    () => ({
      activeIncidentIds: state.cards.map((c) => c.incidentId),
      windowOpen: state.open && state.cards.length > 0,
      showWindow: () => dispatch({ type: "reopen" }),
    }),
    [state.cards, state.open],
  );

  // 위쪽 배너(명세 05장 1장 배너 문단): 한 건이면 "○○ 님 낙상 의심, 지금 확인"(사건 화면으로), 여러 건이면 "진행 중 사건 n건"(담당자는 ST-030, 보호자는 긴급 창).
  // 사건 화면(ST-020·GD-020)은 이 배너를 띄우지 않습니다. 그 화면이 자기 사건 말고 진행 중인 사건 수를 "다른 사건 n건" 띠로 보입니다.
  const banner = useMemo(() => {
    if (!state.banner || state.open || state.cards.some((c) => location.pathname === incidentPath(c.incidentId))) return null;
    const [first] = state.cards;
    if (!first) return null;
    if (state.cards.length > 1) {
      return { text: `진행 중 사건 ${state.cards.length}건`, onClick: () => (isGuardian ? dispatch({ type: "reopen" }) : navigate(ROUTES.incidents)) };
    }
    const { detail } = first;
    const text = detail ? `${detail.recipient.name} 님 ${TYPE_LABEL[detail.type]}, 지금 확인` : "진행 중 사건 1건";
    return { text, onClick: () => confirm(first.incidentId) };
  }, [state.banner, state.open, state.cards, location.pathname, incidentPath, isGuardian, navigate, confirm]);

  return (
    <EmergencyControlsContext.Provider value={controls}>
      {state.notice ? (
        <NoticeStrip label="일반 알림" onClose={() => dispatch({ type: "notice", on: false })}>
          새 알림이 있습니다
        </NoticeStrip>
      ) : null}
      {banner ? (
        <EmergencyBand sticky onClick={banner.onClick}>
          {banner.text}
        </EmergencyBand>
      ) : null}
      {children}
      <EmergencyWindow
        open={state.open}
        cards={state.cards}
        isGuardian={isGuardian}
        messages={messages}
        onConfirm={confirm}
        onLater={() => dispatch({ type: "later" })}
      />
    </EmergencyControlsContext.Provider>
  );
}
