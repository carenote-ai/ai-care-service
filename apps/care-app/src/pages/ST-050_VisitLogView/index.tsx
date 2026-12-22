import { ActionBar, Alert, AppFrame, Button, ConfirmDialog, ForbiddenNotice, InfoRows, ListState } from "@ai-care/ui";
import { useState, type ReactNode } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { isInaccessible } from "../../api/index.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { durationMinutes } from "../../features/visitLog/form.js";
import { SOURCE_LABELS, STATUS_LABELS, formatFieldValue } from "../../features/visitLog/labels.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { useCancelVisitLog, useVisitLog } from "../../features/visitLog/queries.js";
import { detailRows, type DetailRow } from "../../features/visitLog/view.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";

/** 규칙 알림에 걸린 값은 빨간 굵은 글자로 강조합니다(명세 05장 `ST-050`, 모양은 부록 B 336번). */
function valueOf(row: DetailRow): ReactNode {
  const text = row.value ?? "—";
  if (!row.isAlert) return text;
  return (
    <strong className="cn-alertvalue" data-alert="true">
      {text}
    </strong>
  );
}

/** 위쪽 안내 한 줄에 쓰는 알림 값 이름: "정서 위기 언급", "미수신 횟수 3회", "음성 이상" */
const alertName = (row: DetailRow) => (row.field === "voiceAbnormality" ? "음성 이상" : `${row.label} ${row.value ?? ""}`.trim());

/**
 * ST-050 안부확인 기록 보기 (읽기 전용, 명세 05장 `ST-050`). 생활지원사·사회복지사가 함께 씁니다.
 * 수정·취소 버튼은 응답의 `myPermissions.canEdit`(작성자이고 그 날짜 일일 리포트 승인 전)이 참일 때만 보입니다(v0.15 `[제안]`, 부록 B 224번). 서버도 같은 조건으로 막습니다.
 * 버튼이 없을 때는 그 사유를 아래에 한 줄로 보입니다. 모양은 시안(`st-050-visitlog.html`, 부록 B 336번)입니다.
 */
export function VisitLogView() {
  const navigate = useNavigate();
  const { visitLogId = "" } = useParams<{ visitLogId: string }>();
  const { me } = useSession();
  const detail = useVisitLog(visitLogId);
  // 대상자 이름은 기록 응답에 없어 배정 목록에서 찾습니다. 생활지원사·사회복지사 모두 볼 수 있는 목록입니다.
  const recipients = useRecipientDashboard();
  const cancel = useCancelVisitLog(visitLogId);
  const [confirming, setConfirming] = useState(false);
  const home = () => navigate(me?.role === "SOCIAL_WORKER" ? ROUTES.socialWorkerHome : ROUTES.careWorkerHome);
  const log = detail.data;
  useChatScope({ recipientId: log?.recipientId });

  if (detail.isPending || detail.isError || !log) {
    return (
      <AppFrame title="안부확인 기록" onBack={() => navigate(-1)}>
        {detail.isPending ? (
          <ListState state="loading" />
        ) : detail.isError && isInaccessible(detail.error) ? (
          <ForbiddenNotice onHome={home} />
        ) : (
          <ListState state="error" onRetry={() => void detail.refetch()} />
        )}
      </AppFrame>
    );
  }

  // 확인 전 PDF 기록은 확정할 수 있는 사람(작성자)에게 이 화면 대신 `CW-031`로 갑니다(명세 05장 `ST-050`).
  if (log.status === "DRAFT" && log.documentId && me?.role === "CARE_WORKER" && log.myPermissions.canEdit && !cancel.isSuccess) {
    return <Navigate to={ROUTES.extraction(log.documentId)} replace />;
  }

  const { common, typed } = detailRows(log);
  const alerts = [...common, ...typed].filter((r) => r.isAlert);
  const rows = (list: DetailRow[]) => list.map((row) => ({ label: row.label, value: valueOf(row) }));
  const name = recipients.data?.find((r) => r.id === log.recipientId)?.name;
  const date = formatFieldValue("visitDate", log.fields.visitDate) ?? "—";
  const type = formatFieldValue("serviceType", log.fields.serviceType) ?? "—";
  const minutes = durationMinutes(log.fields.startTime, log.fields.endTime);
  const range = `${log.fields.startTime ?? "—"}~${log.fields.endTime ?? "—"}`;
  const isMine = log.careWorkerId === me?.id;
  const cancelled = cancel.isSuccess || log.status === "CANCELLED";
  const canEdit = log.myPermissions.canEdit && !cancelled;
  // 버튼이 없을 때의 사유(명세에 없어 시안의 문구, 부록 B 336번)
  const why = cancelled
    ? "취소한 기록입니다. 보고서에 들어가지 않습니다."
    : !isMine
      ? "작성자만 고치거나 취소할 수 있습니다."
      : log.status === "CONFIRMED"
        ? `${date} 일일 리포트가 승인되어 고칠 수 없습니다.`
        : "이 기록은 고칠 수 없습니다.";

  return (
    <AppFrame title="안부확인 기록" onBack={() => navigate(-1)}>
      {cancel.isSuccess ? <Alert tone="success">기록을 취소했습니다. 보고서에 쓰이지 않습니다.</Alert> : null}
      {cancel.isError ? (
        <Alert tone="danger" title="취소하지 못했습니다">
          {cancel.error instanceof Error ? cancel.error.message : "다시 시도해 주세요."}
        </Alert>
      ) : null}
      {alerts.length > 0 ? (
        <div className="cn-banner small cn-tone-danger">
          <b>사회복지사에게 알림이 간 기록입니다</b>
          {alerts.map(alertName).join(" · ")}
        </div>
      ) : null}
      <section className="cn-formcard" aria-label="기록 요약">
        <div className="cn-loghead">
          <span className="cn-loghead-name">{name ? `${name} 님` : "배정된 대상자"}</span>
          <span className="cn-loghead-chip">{type}</span>
          <span className="cn-loghead-state">{cancel.isSuccess ? STATUS_LABELS.CANCELLED : (STATUS_LABELS[log.status] ?? log.status)}</span>
        </div>
        <InfoRows
          label="기본 정보"
          rows={[
            { label: "일자", value: date },
            { label: "시각", value: minutes === null ? range : `${range} · ${minutes}분` },
            // 작성자 이름은 응답(#114 계약)에 없어 본인 여부만 보입니다.
            { label: "작성자", value: isMine ? "본인" : "다른 담당자" },
            { label: "입력 경로", value: SOURCE_LABELS[log.source] ?? log.source },
          ]}
        />
      </section>
      <section className="cn-formcard" aria-label="공통 항목">
        <h2>공통 항목</h2>
        <InfoRows label="공통 항목" rows={rows(common)} />
      </section>
      {typed.length > 0 ? (
        <section className="cn-formcard" aria-label={`${type} 항목`}>
          <h2>{type}</h2>
          <InfoRows label="제공 형태별 항목" rows={rows(typed)} />
        </section>
      ) : null}
      <section className="cn-formcard" aria-label="메모">
        <h2>메모</h2>
        <p className="cn-logmemo">{log.fields.memo ?? "—"}</p>
      </section>

      {canEdit ? (
        <ActionBar label="기록" note={`${date} 일일 리포트가 승인되기 전까지 고칠 수 있습니다`}>
          <Button variant="secondary" className="cn-act-gray" onClick={() => setConfirming(true)}>
            취소
          </Button>
          <Button onClick={() => navigate(ROUTES.editVisitLog(log.visitLogId))}>수정</Button>
        </ActionBar>
      ) : (
        <ActionBar label="기록" note={why}>
          {null}
        </ActionBar>
      )}

      <ConfirmDialog
        open={confirming}
        sheet
        title="이 기록을 취소할까요?"
        confirmLabel="기록 취소"
        cancelLabel="닫기"
        tone="danger"
        busy={cancel.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => cancel.mutate(undefined, { onSettled: () => setConfirming(false) })}
      >
        {`${name ? `${name} 님 · ` : ""}${date} ${type}. 취소한 기록은 보고서에 들어가지 않습니다. 지워지지는 않고 취소됨으로 남습니다.`}
      </ConfirmDialog>
    </AppFrame>
  );
}
