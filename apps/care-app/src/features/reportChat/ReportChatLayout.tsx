import { FloatingButton } from "@ai-care/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { useSession } from "../../session/SessionProvider.js";
import { useEmergencyControls } from "../emergency/EmergencyContext.js";
import { useChatHistory } from "./chatHistory.js";
import { ReportChatContext, type ChatScope, type ReportChat } from "./context.js";
import { ReportChatSheet } from "./ReportChatSheet.js";

/**
 * 떠 있는 "질문" 버튼과 공통 챗봇 시트(`CM-070`, F-CHAT-04). 페이지가 아니라 지금 화면 위에 올라옵니다.
 * 열림은 방문 기록의 상태로 둡니다. 그래서 뒤로가기는 시트만 닫고, 다른 화면으로 가면 시트가 닫힙니다.
 * 질문과 답은 이 레이아웃(앱 메모리)이 들고 있어서 시트를 닫거나 출처로 이동해도 남고, 로그아웃·계정 바뀜 때 비워집니다.
 */
export function ReportChatLayout() {
  const { me, mustChangePassword } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const emergencyOpen = useEmergencyControls()?.windowOpen ?? false;
  const [scope, setScope] = useState<ChatScope>({});
  const history = useChatHistory(me?.status === "ACTIVE" ? me.id : null);

  const role = me?.status === "ACTIVE" && !mustChangePassword ? me.role : null;
  const isUser = role === "CARE_WORKER" || role === "SOCIAL_WORKER" || role === "GUARDIAN";
  const enabled = isUser && !scope.hidden;
  const requested = (location.state as { reportChat?: unknown } | null)?.reportChat === true;

  const open = useCallback(() => {
    if (requested) return;
    const state = (location.state ?? {}) as object;
    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { state: { ...state, reportChat: true } });
  }, [requested, location, navigate]);
  const close = useCallback(() => navigate(-1), [navigate]);

  // 긴급 창(ST-010)이 뜨면 시트는 닫힙니다.
  useEffect(() => {
    if (requested && emergencyOpen) close();
  }, [requested, emergencyOpen, close]);

  const chat = useMemo<ReportChat>(() => ({ setScope, open }), [open]);

  return (
    <ReportChatContext.Provider value={chat}>
      <Outlet />
      {enabled && !scope.hideButton ? <FloatingButton label="질문" icon="chat" onClick={open} /> : null}
      {enabled && requested && !emergencyOpen ? <ReportChatSheet role={role!} scope={scope} history={history} onClose={close} /> : null}
    </ReportChatContext.Provider>
  );
}
