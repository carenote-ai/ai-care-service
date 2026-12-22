import { Alert, AppFrame, Button, ConfirmDialog, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useCallback, useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isForbidden, isInaccessible } from "../../api/index.js";
import { IncidentRecord } from "../../pages/ST-031_IncidentRecord/index.js";
import { IncidentResponse } from "../../pages/ST-020_IncidentResponse/index.js";
import { DispatchCheckPrompt } from "../../pages/ST-020_IncidentResponse/DispatchCheckPrompt.js";
import { CloseCheckBand } from "../../pages/ST-031_IncidentRecord/CloseCheckBand.js";
import { ActionConfirm } from "../../pages/ST-021_ActionConfirm/index.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { useEmergencyControls } from "../emergency/EmergencyContext.js";
import { useChatScope } from "../reportChat/context.js";
import { LiveSkeletonView } from "../live/LiveSkeletonView.js";
import { LiveTimePanel } from "../live/LiveTimePanel.js";
import { useStaffLive } from "../live/queries.js";
import { IncidentTimeline } from "./IncidentTimeline.js";
import { ClipPlayer, LYING_CLIP_LABEL } from "./ClipPlayer.js";
import { useExtendContactView, useIncidentCache, useIncidentClips, useIncidentDetail, useReadReport } from "./queries.js";
import { CONFIRM_HEADLINE, LYING_DIRECT_CLOSE } from "./actionConfirm.js";
import { useActionFlow } from "./useActionFlow.js";
import { REOPEN_CONFIRM_TEXT, useReopenFlow } from "./useReopenFlow.js";
import { STATE_CONFIRM_TEXT, useStateConfirmFlow } from "./useStateConfirmFlow.js";
import { CONFIRM_FALSE_TEXT, OUTCOME_ANCHOR_ID, notificationTypeFrom, useCloseCheckFlow, useDispatchCheckFlow, type CheckNotice } from "./useCheckReply.js";
import { useNowMs } from "./useNowMs.js";
import { isLyingCheck, screenFor, stripContact, type ActionButtonKey } from "./view.js";

/** 닫은 뒤 확인·도착 확인의 결과 띠와 저장 실패 띠(재시도) */
function CheckResult({ notice, failure }: { notice: CheckNotice | null; failure: { text: string; onRetry: () => void } | null }) {
  return (
    <>
      {failure ? (
        <Alert tone="danger">
          <div className="flex flex-wrap items-center gap-2">
            <span>{failure.text}</span>
            <Button variant="danger" size="medium" onClick={failure.onRetry}>
              재시도
            </Button>
          </div>
        </Alert>
      ) : null}
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
    </>
  );
}

/** 결과 분류 영역(결과 입력)으로 옮겨 갑니다. 영역이 아직 없으면(상세를 다시 받는 중) 다음 그리기에서 한 번 더 찾습니다. */
function focusOutcome() {
  const go = () => {
    const el = document.getElementById(OUTCOME_ANCHOR_ID);
    if (!el) return false;
    el.scrollIntoView?.({ block: "start" });
    el.focus();
    return true;
  };
  if (!go()) setTimeout(go, 0);
}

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
  const stateFlow = useStateConfirmFlow(accountId, incidentId);
  const closeCheck = useCloseCheckFlow(accountId, incidentId);
  const onArrived = useCallback(() => focusOutcome(), []);
  const dispatchCheck = useDispatchCheckFlow(accountId, incidentId, onArrived);
  // 닫은 뒤 확인·도착 확인 알림을 눌러 들어왔는지(#136). 사건 상세에는 "이 확인 요청을 받았는지"가 없어 알림 종류로 정합니다.
  const notificationType = notificationTypeFrom(location.state);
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

  // 받아 둔 상세가 있어도 다시 받기가 403·404면(배정이 빠짐) 주소·전화번호를 계속 보이지 않습니다. 연결 끊김·5xx는 받아 둔 상세를 둡니다.
  const isBlocked = query.isError && isInaccessible(query.error);
  if (!detail || isBlocked) {
    const error = query.error;
    // 조치·답을 거절당해 이 화면으로 바뀌면 저장하지 않았다는 안내를 함께 남깁니다.
    const refused = actionFlow.notice ?? reopenFlow.notice ?? stateFlow.notice ?? closeCheck.notice ?? dispatchCheck.notice;
    return (
      <AppFrame title="사건" onBack={onBack}>
        {refused ? <Alert tone={refused.tone}>{refused.text}</Alert> : null}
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

  // 닫은 뒤 확인(F-INC-10): 오탐으로 끝난 사건의 `ST-031` 위쪽 띠. 답할 시간은 서버가 준 `call119Until`입니다.
  const showCloseCheck = notificationType === "INCIDENT_CLOSE_CHECK" && detail.status === "DISMISSED" && !closeCheck.isClosed;
  // 도착 확인(F-INC-11): "현장 출동"으로 끝낸 본인에게. 기다리는 질문이 있는지는 서버가 답할 때 정합니다(없으면 409).
  const showDispatchCheck = notificationType === "DISPATCH_CHECK" && detail.action?.actionType === "ON_SITE" && !dispatchCheck.isClosed;
  const closeCheckPanel =
    notificationType === "INCIDENT_CLOSE_CHECK" ? (
      <>
        <CheckResult notice={closeCheck.notice} failure={closeCheck.failure} />
        {showCloseCheck ? (
          <CloseCheckBand
            until={detail.myPermissions.call119Until}
            nowMs={nowMs}
            busy={closeCheck.busy}
            onCall119={closeCheck.call119}
            onConfirmFalse={closeCheck.confirmFalse}
          />
        ) : null}
      </>
    ) : null;
  const dispatchCheckPanel =
    notificationType === "DISPATCH_CHECK" ? (
      <>
        <CheckResult notice={dispatchCheck.notice} failure={dispatchCheck.failure} />
        {showDispatchCheck ? <DispatchCheckPrompt busy={dispatchCheck.busy} onReply={dispatchCheck.reply} /> : null}
      </>
    ) : null;
  // 닫은 뒤 확인의 확인 창. "119 신고"는 `ST-021`과 같은 머리말(대상자 이름, 119 신고 문구)이고, 닫은 뒤 확인 API에 메모가 없어 메모 칸은 두지 않습니다.
  // "오탐 맞음"은 명세 05장 11의 문구입니다. 창을 닫는 것은 답이 아닙니다.
  const closeCheckDialog = closeCheck.dialog ? (
    closeCheck.dialog.reply === "CALL_119" ? (
      <ConfirmDialog
        open
        sheet
        title="조치 확인"
        tone="danger"
        confirmLabel={closeCheck.dialog.busy ? "저장 중…" : "확인"}
        onConfirm={closeCheck.dialog.confirm}
        onCancel={closeCheck.dialog.cancel}
        busy={closeCheck.dialog.busy}
      >
        <div className="flex flex-col items-center gap-2 text-center">
          <p className="text-huge font-bold text-fg-strong">{detail.recipient.name} 님</p>
          <p className="text-big font-bold text-fg-primary">{CONFIRM_HEADLINE.CALL_119}</p>
        </div>
      </ConfirmDialog>
    ) : (
      <ConfirmDialog open title="오탐 맞음" confirmLabel="오탐 맞음" onConfirm={closeCheck.dialog.confirm} onCancel={closeCheck.dialog.cancel} busy={closeCheck.dialog.busy}>
        <p>{CONFIRM_FALSE_TEXT}</p>
      </ConfirmDialog>
    )
  ) : null;

  // 사건 기록에도 다른 담당자가 오탐으로 끝낸 사건이면 "119 신고"가 있어, 같은 확인 창을 씁니다.
  if (screen === "RECORD") {
    return (
      <>
        <IncidentRecord
          detail={detail}
          player={<ClipPlayer query={clips} label={detail.type === "LYING_LONG" ? LYING_CLIP_LABEL : undefined} />}
          onBack={onBack}
          isStale={isStale}
          nowMs={nowMs}
          onSelectAction={actionFlow.select}
          saveFailure={saveFailure}
          actionNotice={actionFlow.notice ?? reopenFlow.notice}
          onReopen={reopenFlow.start}
          checkPanel={closeCheckPanel ?? dispatchCheckPanel}
          hideCall119={showCloseCheck}
          timeline={<IncidentTimeline incidentId={detail.id} canAddNote />}
        />
        {confirm}
        {reopenConfirm}
        {closeCheckDialog}
      </>
    );
  }

  // 누움 확인 형태의 "정상"·"방문 필요"는 확인 창 없이 종료 수단을 채워 바로 저장합니다(F-INC-08).
  const selectResponseAction = (key: ActionButtonKey) => {
    const direct = LYING_DIRECT_CLOSE[key];
    if (isLyingCheck(detail) && direct) actionFlow.sendNow(key, direct);
    else actionFlow.select(key);
  };

  const otherIncidentCount = (controls?.activeIncidentIds ?? []).filter((id) => id !== incidentId).length;
  return (
    <>
      <IncidentResponse
        detail={detail}
        player={<ClipPlayer query={clips} label={detail.type === "LYING_LONG" ? LYING_CLIP_LABEL : undefined} />}
        nowMs={nowMs}
        onBack={onBack}
        otherIncidentCount={otherIncidentCount}
        onShowOtherIncidents={() => controls?.showWindow()}
        isStale={isStale}
        onExtendContactView={() => extend.mutate()}
        isExtending={extend.isPending}
        extendFailed={extend.isError}
        onSelectAction={selectResponseAction}
        saveFailure={saveFailure}
        actionNotice={actionFlow.notice}
        onConfirmState={stateFlow.start}
        stateNotice={stateFlow.notice}
        live={
          live.state ? (
            <LiveTimePanel title="실시간" state={live.state} extend={live.extend} notice={live.notice ?? live.skeleton.notice}>
              {live.skeleton.canStart ? (
                <Button variant="secondary" size="medium" onClick={live.skeleton.start}>
                  실시간
                </Button>
              ) : null}
              {live.skeleton.isViewing ? (
                <LiveSkeletonView
                  incidentId={incidentId}
                  wsTicket={live.skeleton.wsTicket}
                  renewTicket={live.skeleton.renewTicket}
                  videoAccess={live.skeleton.video}
                  nowMs={nowMs}
                  cameraNames={new Map(detail?.cameras.map((c) => [c.deviceId, c.label]))}
                />
              ) : null}
            </LiveTimePanel>
          ) : null
        }
        checkPanel={closeCheckPanel ?? dispatchCheckPanel}
        timeline={<IncidentTimeline incidentId={detail.id} canAddNote />}
      />
      {confirm}
      {closeCheckDialog}
      {/* "상태 확인됨"(F-ESC-10)의 확인 창(명세 05장 11 `ST-020` 상태 확인됨). */}
      {stateFlow.dialog ? (
        <ConfirmDialog open title="상태 확인됨" confirmLabel="상태 확인됨" onConfirm={stateFlow.dialog.confirm} onCancel={stateFlow.dialog.cancel} busy={stateFlow.dialog.busy}>
          <p>{STATE_CONFIRM_TEXT}</p>
          {stateFlow.dialog.message ? <Alert tone="danger">{stateFlow.dialog.message}</Alert> : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
