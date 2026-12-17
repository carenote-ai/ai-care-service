import { Alert, AppFrame, Button, ConfirmDialog, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import { IncidentRecord } from "../../pages/ST-031_IncidentRecord/index.js";
import { IncidentResponse } from "../../pages/ST-020_IncidentResponse/index.js";
import { ActionConfirm } from "../../pages/ST-021_ActionConfirm/index.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { useEmergencyControls } from "../emergency/EmergencyContext.js";
import { useChatScope } from "../reportChat/context.js";
import { LiveTimePanel } from "../live/LiveTimePanel.js";
import { useStaffLive } from "../live/queries.js";
import { ClipPlayer } from "./ClipPlayer.js";
import { useExtendContactView, useIncidentCache, useIncidentClips, useIncidentDetail, useReadReport } from "./queries.js";
import { useActionFlow } from "./useActionFlow.js";
import { REOPEN_CONFIRM_TEXT, useReopenFlow } from "./useReopenFlow.js";
import { useNowMs } from "./useNowMs.js";
import { screenFor, stripContact } from "./view.js";

function notificationIdFrom(state: unknown): string | null {
  const value = (state as { notificationId?: unknown } | null)?.notificationId;
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * `/incidents/:incidentId`. 서버가 준 `view`로 `ST-020` 사건 대응과 `ST-031` 사건 기록 가운데 하나를 엽니다(명세 06장 3-4).
 * 주소를 직접 넣어 들어와도 같고, 대응 중에 화면을 열어 둔 채 `contactViewUntil`이 지나면 새로 고침 없이 `ST-031`로 바뀝니다.
 */
export function IncidentScreen() {
  const { incidentId = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { me } = useSession();
  const controls = useEmergencyControls();
  const { query, accountId } = useIncidentDetail(incidentId);
  const clips = useIncidentClips(accountId, incidentId);
  const cache = useIncidentCache(accountId, incidentId);
  const extend = useExtendContactView(accountId, incidentId);
  const actionFlow = useActionFlow(accountId, incidentId, me?.name ?? "");
  const reopenFlow = useReopenFlow(accountId, incidentId);
  const detail = query.data;
  const nowMs = useNowMs(true);
  const live = useStaffLive(accountId, incidentId, detail, nowMs);
  const screen = detail ? screenFor(detail, nowMs) : null;
  // 챗봇: 사건 대응(ST-020·021)과 아직 어느 화면인지 모를 때는 숨기고, 사건 기록(ST-031)은 그 대상자로 묻습니다(#689).
  useChatScope(screen === "RECORD" ? { recipientId: detail?.recipient.id } : { hidden: true });

  // 열람 보고에 쓸 알림 ID: 푸시로 들어온 값(라우터 상태)이 먼저이고, 없으면 사건 상세가 준 내 알림 ID입니다(푸시 없이 연 경우, F-NTF-03).
  useReadReport(notificationIdFrom(location.state) ?? detail?.myNotification?.id ?? null, screen === "RESPONSE");

  // 열람 시간이 지나 `ST-031`로 바뀔 때 받아 둔 주소·전화번호를 지우고, 서버에서 다시 받습니다(서버가 응답에서 뺍니다).
  const expired = detail !== undefined && detail.myPermissions.view === "RESPONSE" && screen === "RECORD";
  useEffect(() => {
    if (!expired) return;
    cache.update(stripContact);
    void cache.refetch();
  }, [expired, cache]);

  const onBack = () => {
    // 앱 안에서 들어왔으면 앞 화면으로, 주소를 바로 열었으면 역할별 홈으로 갑니다. 긴급 창으로 돌아오는 판단은 긴급 창이 합니다.
    if (location.key !== "default") navigate(-1);
    else navigate((me ? homeFor(me.role) : null) ?? ROUTES.start, { replace: true });
  };

  if (!detail) {
    const error = query.error;
    return (
      <AppFrame title="사건" onBack={onBack}>
        {query.isError && isForbidden(error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : query.isError && error instanceof ApiError && error.status === 404 ? (
          <Alert tone="warning" title="사건을 찾을 수 없습니다">
            <Button variant="secondary" size="medium" onClick={onBack}>
              돌아가기
            </Button>
          </Alert>
        ) : query.isError ? (
          <ListState state="error" onRetry={() => void query.refetch()} />
        ) : (
          <ListState state="loading" />
        )}
      </AppFrame>
    );
  }

  // 다시 받는 데 실패해도 이미 받은 상세는 그대로 보입니다.
  const isStale = query.isError;

  const { dialog } = actionFlow;
  const saveFailure = actionFlow.failure ? { text: actionFlow.failure.text, onRetry: actionFlow.failure.retry } : null;
  const confirm = dialog ? (
    <ActionConfirm
      recipientName={detail.recipient.name}
      actionKey={dialog.key}
      closeMethod={dialog.closeMethod}
      memo={dialog.memo}
      phase={dialog.phase}
      message={dialog.message}
      isConfirmable={dialog.isConfirmable}
      onCloseMethod={dialog.setCloseMethod}
      onMemo={dialog.setMemo}
      onConfirm={dialog.confirm}
      onCancel={dialog.cancel}
    />
  ) : null;

  // "오탐 취소"(F-INC-09)의 확인 창(명세 05장 11 `ST-031` 오탐 취소).
  const reopenDialog = reopenFlow.dialog;
  const reopenConfirm = reopenDialog ? (
    <ConfirmDialog
      open
      title="오탐 취소"
      confirmLabel="다시 열기"
      onConfirm={reopenDialog.confirm}
      onCancel={reopenDialog.cancel}
      busy={reopenDialog.busy}
    >
      <p>{REOPEN_CONFIRM_TEXT}</p>
      {reopenDialog.message ? <Alert tone="danger">{reopenDialog.message}</Alert> : null}
    </ConfirmDialog>
  ) : null;

  // 사건 기록에도 다른 담당자가 오탐으로 끝낸 사건이면 "119 신고"가 있어, 같은 확인 창을 씁니다.
  if (screen === "RECORD") {
    return (
      <>
        <IncidentRecord
          detail={detail}
          player={<ClipPlayer query={clips} />}
          onBack={onBack}
          isStale={isStale}
          nowMs={nowMs}
          onSelectAction={actionFlow.select}
          saveFailure={saveFailure}
          actionNotice={actionFlow.notice ?? reopenFlow.notice}
          onReopen={reopenFlow.start}
        />
        {confirm}
        {reopenConfirm}
      </>
    );
  }

  const otherIncidentCount = (controls?.activeIncidentIds ?? []).filter((id) => id !== incidentId).length;
  return (
    <>
      <IncidentResponse
        detail={detail}
        player={<ClipPlayer query={clips} />}
        nowMs={nowMs}
        onBack={onBack}
        otherIncidentCount={otherIncidentCount}
        onShowOtherIncidents={() => controls?.showWindow()}
        isStale={isStale}
        onExtendContactView={() => extend.mutate()}
        isExtending={extend.isPending}
        extendFailed={extend.isError}
        onSelectAction={actionFlow.select}
        saveFailure={saveFailure}
        actionNotice={actionFlow.notice}
        live={live.state ? <LiveTimePanel title="실시간" state={live.state} extend={live.extend} notice={live.notice} /> : null}
      />
      {confirm}
    </>
  );
}
