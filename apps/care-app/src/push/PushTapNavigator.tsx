import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ROUTES } from "../routes.js";
import { homeFor } from "../session/destination.js";
import { targetOf } from "../features/notifications/destination.js";
import { useReportNotificationRead } from "../features/notifications/queries.js";
import { cameraOffNotice } from "../features/recipientHelp/cameraOff.js";
import { usePhoneStatus } from "../recipientPhone/RecipientPhoneProvider.js";
import { useServices, useSession } from "../session/SessionProvider.js";
import { OPEN_EMERGENCY_WINDOW, type NotificationTap } from "./types.js";

/**
 * 시스템 알림을 눌러 앱에 들어오면 그 알림의 화면으로 보냅니다(이슈 #125 할 일 3번, 화면은 없음). 문서 추출 알림은 `CW-031`·`CW-030`(#157), 규칙 알림(`VISIT_FLAG`)은 `ST-050`입니다(#187).
 * 담당자는 `ST-020`, 보호자는 `GD-020`입니다. 알림 ID를 라우터 상태(`state.notificationId`)로 넘겨 화면이 그 알림으로 열람(`READ`)을 보고하게 합니다.
 * 앱이 꺼져 있다가 알림으로 켜지면 세션을 확인하는 동안(`checking`) 기다렸다가 갑니다. 로그인이 풀려 있으면 로그인 화면을 거쳐 같은 화면으로 돌아옵니다.
 * (로그인 화면은 원래 주소만 기억해, 이때 알림 ID는 사라지고 화면이 사건 상세의 `myNotification`을 씁니다.)
 */
export function PushTapNavigator() {
  const { push } = useServices();
  const { status, me } = useSession();
  const phoneRegistered = usePhoneStatus() === "registered";
  const navigate = useNavigate();
  const { pathname, state: locationState } = useLocation();
  const pending = useRef<NotificationTap | null>(null);
  const reportRead = useReportNotificationRead();
  const reportReadRef = useRef(reportRead.mutate);
  reportReadRef.current = reportRead.mutate;
  const latest = useRef({ status, role: me?.role ?? null, pathname, phoneRegistered });
  latest.current = { status, role: me?.role ?? null, pathname, phoneRegistered };

  const flush = useCallback(() => {
    const tap = pending.current;
    // 시작 화면(`/`)은 세션 확인 뒤 홈이나 로그인으로 스스로 옮겨 갑니다. 그 전에 가면 덮어쓰이므로 옮겨 간 뒤에 갑니다(#124).
    // 서버에 닿지 못하면(`unreachable`) 시작 화면이 그대로 남으므로 기다리지 않고 갑니다. 갈 곳의 문이 시작 화면에서 `CM-090`을 보여 줍니다.
    const { status: current, pathname: here } = latest.current;
    // 등록한 대상자 폰은 어떤 알림을 눌러도 `RC-010`으로 갑니다(담당자 화면이 없음). 본인 확인(`RC-020`)·카메라 꺼짐은 `RC-010`이 서버·푸시로 알아 그립니다(#171).
    if (tap && latest.current.phoneRegistered) {
      pending.current = null;
      if ("type" in tap && tap.type === "DEVICE_OFFLINE") cameraOffNotice.show();
      navigate(ROUTES.recipientHome);
      return;
    }
    if (!tap || current === "checking" || (here === ROUTES.start && current !== "unreachable")) return;
    // 사건이 없는 그 밖의 알림(이슈 1072)은 역할을 알아야 갈 화면이 정해집니다. 로그인 전이면 로그인한 뒤에 갑니다.
    if ("type" in tap && tap.type === "GENERAL") {
      const role = latest.current.role;
      if (!role) {
        if (current === "unreachable") pending.current = null;
        return;
      }
      pending.current = null;
      const target = targetOf({ id: tap.notificationId, type: tap.notificationType, incidentId: null, reportId: tap.reportId, visitLogId: tap.visitLogId, recipientId: tap.recipientId }, role);
      // 알림함에서 눌렀을 때와 같이 도착 화면을 열 때 `READ`를 보고합니다(G-57).
      reportReadRef.current(tap.notificationId);
      navigate(target.path);
      return;
    }
    pending.current = null;
    // 사건이 없는 기기 끊김 알림은 담당자·보호자 앱에서는 갈 화면이 없습니다(대상자 폰만 `RC-010`에서 받음).
    if ("type" in tap && tap.type === "DEVICE_OFFLINE") return;
    if ("type" in tap) {
      // `ST-050`이 확인 전 PDF 기록을 `CW-031`로 넘깁니다. 추출에 실패했으면 `CW-030`입니다.
      // 규칙 알림(`VISIT_FLAG`, #187)은 늘 `visitLogId`가 있어 그 기록의 `ST-050`입니다.
      navigate(tap.visitLogId ? ROUTES.visitLog(tap.visitLogId) : ROUTES.pdfUpload);
      return;
    }
    // 묶음 알림("긴급 사건 n건", #181)은 한 사건의 화면이 아니라 긴급 창(`ST-010`)을 엽니다. 역할 홈으로 가서 창을 열게 하고(`EmergencyProvider`),
    // 열람(`READ`)은 창의 카드를 눌러 사건별 알림 ID로 보고합니다. 역할을 아직 모르면(서버에 닿지 못함) 마지막 사건 화면으로 갑니다.
    const home = latest.current.role ? homeFor(latest.current.role) : null;
    if (tap.bundle && home) {
      navigate(home, { state: { [OPEN_EMERGENCY_WINDOW]: true } });
      return;
    }
    const path = latest.current.role === "GUARDIAN" ? ROUTES.guardianIncident(tap.incidentId) : ROUTES.incident(tap.incidentId);
    // `recipientId`는 서버에 닿지 못할 때 시작 화면이 저장 목록에서 대상자를 찾는 데 씁니다(`CM-090`, F-OPS-07).
    // 알림 종류는 닫은 뒤 확인·도착 확인 알림이면 사건 화면이 답하는 버튼을 여는 데 씁니다(#136).
    navigate(path, {
      state: {
        notificationId: tap.notificationId,
        ...(tap.recipientId ? { recipientId: tap.recipientId } : {}),
        ...(tap.notificationType ? { notificationType: tap.notificationType } : {}),
      },
    });
  }, [navigate]);

  useEffect(
    () =>
      push.onNotificationTap?.((tap) => {
        pending.current = tap;
        flush();
      }),
    [push, flush],
  );

  useEffect(() => {
    flush();
  }, [status, me, pathname, phoneRegistered, flush]);

  // 서버에 닿지 못할 때는 역할을 몰라 담당자 사건 주소로 갑니다. 서버가 돌아와 보호자로 확인되면 보호자 사건 화면(GD-020)으로 옮깁니다.
  // 담당자 사건 화면에는 역할 문이 없어 보호자가 거기 남으면 담당자 화면이 보입니다(#124).
  useEffect(() => {
    if (status !== "authenticated" || me?.role !== "GUARDIAN") return;
    const match = /^\/incidents\/([^/]+)$/.exec(pathname);
    if (match?.[1]) navigate(ROUTES.guardianIncident(match[1]), { replace: true, state: locationState });
  }, [status, me, pathname, locationState, navigate]);

  return null;
}
