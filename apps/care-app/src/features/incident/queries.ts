import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { ApiError, isInaccessible, type IncidentDetail } from "../../api/index.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

/**
 * 대응 중(`contactViewUntil`이 있는) 화면을 다시 받는 간격. "연장" 버튼은 끝나기 10분 전부터 보이는데(명세 03 F-INC-02),
 * 서버가 그 시각에 `INCIDENT_UPDATED`를 보낸다는 규정이 없어 화면이 열려 있는 동안 이 간격으로 확인합니다.
 * `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문 "확인이 필요한 점").
 */
const CONTACT_VIEW_REFRESH_MS = 60_000;

/** 같은 사건이라도 계정이 다르면 다른 칸입니다. 로그아웃·계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않게 합니다. */
export function incidentQueryKey(accountId: string, incidentId: string) {
  return ["incidents", accountId, incidentId] as const;
}

/** 상세를 403·404로 거절당했다는 표시. 상세 칸과 따로 두어 그 뒤의 실패(5xx·연결 끊김)나 받아 둔 상세를 고치는 일이 지우지 못하게 합니다. */
const incidentBlockedKey = (accountId: string, incidentId: string) => ["incident-blocked", accountId, incidentId] as const;

/**
 * 사건 상세. `INCIDENT_UPDATED`를 받으면 새로 고침 없이 다시 받고, 다시 받는 동안에도 이미 받은 상세는 그대로 보입니다.
 * 새로 요청하면 앞선 요청은 취소되어 늦게 온 오래된 응답이 새 응답을 덮지 않습니다.
 */
export function useIncidentDetail(incidentId: string) {
  const { api, realtime } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  const queryKey = incidentQueryKey(accountId, incidentId);
  const query = useQuery({
    queryKey,
    // 접근을 잃으면 표시를 남기고, 다시 상세를 받는 데 성공할 때까지 받아 둔 상세를 보이지 않습니다.
    // 새 요청이 시작돼 버려진 요청(`signal.aborted`)은 늦게 끝나도 표시를 바꾸지 않습니다.
    queryFn: async ({ signal }) => {
      try {
        const detail = await api.getIncidentDetail(incidentId);
        if (!signal.aborted) queryClient.setQueryData(incidentBlockedKey(accountId, incidentId), null);
        return detail;
      } catch (error) {
        if (!signal.aborted && isInaccessible(error)) queryClient.setQueryData(incidentBlockedKey(accountId, incidentId), error);
        throw error;
      }
    },
    enabled: accountId !== "" && incidentId !== "",
    refetchInterval: (q) => (q.state.data?.myPermissions.contactViewUntil ? CONTACT_VIEW_REFRESH_MS : false),
  });
  useEffect(
    () =>
      realtime.subscribe((update) => {
        if (update.incidentId === incidentId) void queryClient.invalidateQueries({ queryKey: incidentQueryKey(accountId, incidentId) });
      }),
    [realtime, queryClient, accountId, incidentId],
  );
  const blocked = useQuery<unknown>({ queryKey: incidentBlockedKey(accountId, incidentId), queryFn: skipToken }).data ?? null;
  return { query, queryKey, accountId, blocked };
}

/** 직전 10초 좌표. 상세와 같이 받기 시작해 화면이 뜨면 바로 재생합니다. `INCIDENT_UPDATED`가 오면 상세와 함께 다시 받습니다. */
export function useIncidentClips(accountId: string, incidentId: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: [...incidentQueryKey(accountId, incidentId), "clips"],
    queryFn: () => api.getIncidentClips(incidentId),
    enabled: accountId !== "" && incidentId !== "",
  });
}
export type IncidentClipsQuery = ReturnType<typeof useIncidentClips>;

/** 사건 타임라인(F-INC-06). 사건 상세 칸 아래에 두어 `INCIDENT_UPDATED`가 오면 상세와 함께 다시 받습니다. */
export function useIncidentTimeline(incidentId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({
    queryKey: [...incidentQueryKey(accountId, incidentId), "timeline"],
    queryFn: () => api.getIncidentTimeline(incidentId),
    enabled: accountId !== "" && incidentId !== "",
  });
}

/** 타임라인 메모 추가. 끝나면 타임라인을 다시 받습니다. */
export function useAddTimelineNote(incidentId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: (text: string) => api.addTimelineNote(incidentId, { text }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: [...incidentQueryKey(accountId, incidentId), "timeline"] }),
  });
}

/** 받아 둔 상세를 바꿉니다(열람 시간이 지났을 때 주소를 지우는 데 씁니다). */
export function useIncidentCache(accountId: string, incidentId: string) {
  const queryClient = useQueryClient();
  return useMemo(
    () => ({
      update(change: (detail: IncidentDetail) => IncidentDetail) {
        queryClient.setQueryData<IncidentDetail>(incidentQueryKey(accountId, incidentId), (prev) => (prev ? change(prev) : prev));
      },
      refetch() {
        return queryClient.invalidateQueries({ queryKey: incidentQueryKey(accountId, incidentId) });
      },
    }),
    [queryClient, accountId, incidentId],
  );
}

/** 조치 뒤 열람 시간 연장(조치한 본인만). 끝나면 상세를 다시 받습니다. */
export function useExtendContactView(accountId: string, incidentId: string) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.extendContactView(incidentId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: incidentQueryKey(accountId, incidentId) }),
  });
}

/**
 * 화면에 들어온 시점의 열람(`READ`) 보고(명세 03 F-NTF-03). 로그인 토큰으로 부르고 `ackToken`은 싣지 않습니다.
 * - 알림 ID는 호출하는 화면이 고릅니다(푸시로 받은 값 → 사건 상세의 `myNotification.id`). 둘 다 없으면 `notificationId`가 `null`이라 보내지 않습니다. 열람 처리와 단계 판단은 서버가 합니다.
 * - 실패하면 최대 3번 다시 보냅니다. 서버가 거절한 요청(4xx)은 다시 보내지 않습니다. 다시 보내는 간격은 명세에 없어 바로 다시 보냅니다.
 * - 화면이 떠 있는 동안 알림 ID가 바뀌면(예: 상세를 다시 받았더니 2차 알림 ID가 옴) 새 ID로 한 번 더 보냅니다. 마지막으로 보낸 ID 하나만 기억하므로 같은 ID가 이어서 오면 더 보내지 않고, A → B → A로 바뀌면 A를 다시 보냅니다. 같은 (알림, 상태)의 중복은 서버가 막습니다.
 * - 계정이 바뀌면 이 화면이 사라지므로 다음 계정이 보내지 않습니다.
 */
export function useReadReport(notificationId: string | null, active: boolean) {
  const { api } = useServices();
  const sent = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active || !notificationId || sent.current === notificationId) return;
    sent.current = notificationId;
    void (async () => {
      for (let attempt = 0; attempt < 4 && alive.current; attempt++) {
        try {
          await api.reportNotificationEvent(notificationId, { status: "READ", occurredAt: new Date().toISOString() });
          return;
        } catch (error) {
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) return;
        }
      }
    })();
  }, [api, notificationId, active]);
}
