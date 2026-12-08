import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, InfoRows, ListState } from "@ai-care/ui";
import { useState, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useRecipientDashboard } from "../../features/home/queries.js";
import { durationMinutes } from "../../features/visitLog/form.js";
import { SOURCE_LABELS, STATUS_LABELS, formatFieldValue } from "../../features/visitLog/labels.js";
import { useCancelVisitLog, useVisitLog } from "../../features/visitLog/queries.js";
import { detailRows, type DetailRow } from "../../features/visitLog/view.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";

/** 규칙 알림에 걸린 값은 "규칙 알림" 배지를 붙여 강조합니다(명세 05장 `ST-050`). */
function valueOf(row: DetailRow): ReactNode {
  const text = row.value ?? "—";
  if (!row.isAlert) return text;
  return (
    <span className="flex items-center gap-2" data-alert="true">
      <strong className="text-danger-fg">{text}</strong>
      <Badge tone="danger" appearance="solid">
        규칙 알림
      </Badge>
    </span>
  );
}

/**
 * ST-050 안부확인 기록 보기 (읽기 전용, 명세 05장 `ST-050`). 생활지원사·사회복지사가 함께 씁니다.
 * 수정·취소 버튼은 응답의 `myPermissions.canEdit`(작성자이고 그 날짜 일일 리포트 승인 전)이 참일 때만 보입니다. 서버도 같은 조건으로 막습니다.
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

  return (
    <AppShell title="안부확인 기록" onBack={() => navigate(-1)}>
      {detail.isPending ? (
        <ListState state="loading" />
      ) : detail.isError && isForbidden(detail.error) ? (
        <ForbiddenNotice onHome={home} />
      ) : detail.isError || !log ? (
        <ListState state="error" onRetry={() => void detail.refetch()} />
      ) : (
        <>
          {cancel.isSuccess ? <Alert tone="success">기록을 취소했습니다. 보고서에 쓰이지 않습니다.</Alert> : null}
          {cancel.isError ? (
            <Alert tone="danger" title="취소하지 못했습니다">
              {cancel.error instanceof Error ? cancel.error.message : "다시 시도해 주세요."}
            </Alert>
          ) : null}
          <Card title="기본 정보">
            <InfoRows
              label="기본 정보"
              rows={[
                { label: "대상자", value: recipients.data?.find((r) => r.id === log.recipientId)?.name ?? "배정된 대상자" },
                { label: "일자", value: formatFieldValue("visitDate", log.fields.visitDate) ?? "—" },
                { label: "제공 형태", value: formatFieldValue("serviceType", log.fields.serviceType) ?? "—" },
                {
                  label: "시작·종료",
                  value: (() => {
                    const minutes = durationMinutes(log.fields.startTime, log.fields.endTime);
                    const range = `${log.fields.startTime ?? "—"}~${log.fields.endTime ?? "—"}`;
                    return minutes === null ? range : `${range} (${minutes}분)`;
                  })(),
                },
                // 작성자 이름은 응답(#114 계약)에 없어 본인 여부만 보입니다(PR 본문 "확인이 필요한 점").
                { label: "작성자", value: log.careWorkerId === me?.id ? "본인" : "다른 담당자" },
                { label: "입력 경로", value: SOURCE_LABELS[log.source] ?? log.source },
                { label: "상태", value: STATUS_LABELS[log.status] ?? log.status },
              ]}
            />
          </Card>
          {(() => {
            const { common, typed } = detailRows(log);
            const rows = (list: DetailRow[]) => list.map((row) => ({ label: row.label, value: valueOf(row) }));
            return (
              <>
                <Card title="공통 항목">
                  <InfoRows label="공통 항목" rows={rows(common)} />
                </Card>
                {typed.length > 0 ? (
                  <Card title={log.fields.serviceType === "PHONE" ? "전화 항목" : "방문 항목"}>
                    <InfoRows label="제공 형태별 항목" rows={rows(typed)} />
                  </Card>
                ) : null}
              </>
            );
          })()}
          <Card title="메모">
            <p className="whitespace-pre-wrap">{log.fields.memo ?? "—"}</p>
          </Card>

          {log.myPermissions.canEdit && !cancel.isSuccess ? (
            <div className="grid grid-cols-2 gap-3">
              <Button block onClick={() => navigate(ROUTES.editVisitLog(log.visitLogId))}>
                수정
              </Button>
              <Button block variant="secondary" onClick={() => setConfirming(true)}>
                취소
              </Button>
            </div>
          ) : null}

          <ConfirmDialog
            open={confirming}
            title="안부확인 취소"
            confirmLabel="기록 취소"
            cancelLabel="닫기"
            tone="danger"
            busy={cancel.isPending}
            onCancel={() => setConfirming(false)}
            onConfirm={() => cancel.mutate(undefined, { onSettled: () => setConfirming(false) })}
          >
            이 기록을 취소합니다. 보고서에 쓰이지 않습니다
          </ConfirmDialog>
        </>
      )}
    </AppShell>
  );
}
