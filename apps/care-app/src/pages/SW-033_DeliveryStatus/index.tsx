import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, InfoRows, ListState, formatKstDate, formatKstDateTime } from "@ai-care/ui";
import type { DeliveryChannel, DeliveryStatus as Status, ReportDeliveryFailureReason } from "@ai-care/contracts";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isInaccessible, type ReportDeliveryItem } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { REPORT_STATUS_LABEL, REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { useReport, useReportDeliveries, useResendReport } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { homeFor } from "../../session/destination.js";
import type { ReportListLocationState } from "../SW-020_ReportList/index.js";

const CHANNEL_LABEL: Record<DeliveryChannel, string> = { APP_PUSH: "앱", EMAIL: "메일" };
const RESULT_LABEL: Record<Status, string> = { PENDING: "보내는 중", DELIVERED: "전달됨", DELIVERY_FAILED: "실패" };
const RESULT_TONE: Record<Status, "gray" | "success" | "danger"> = { PENDING: "gray", DELIVERED: "success", DELIVERY_FAILED: "danger" };
const FAILURE_LABEL: Record<ReportDeliveryFailureReason, string> = {
  PDF_FAILED: "PDF를 만들지 못했습니다",
  ATTACHMENT_TOO_LARGE: "첨부 파일이 너무 큽니다",
  MAIL_SEND_FAILED: "메일을 보내지 못했습니다",
  MAIL_QUOTA_EXCEEDED: "오늘 메일 발송 한도를 넘어 다음 날 다시 보냅니다",
  PUSH_REQUEST_FAILED: "앱 알림을 보내지 못했습니다",
};

const whoText = (item: ReportDeliveryItem) => `${item.audience === "AGENCY" ? "기관" : "보호자"} ${item.recipientName}`;
const errorText = (error: unknown) => (error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요.");

function AttachmentButton({ reportId, deliveryId, onError }: { reportId: string; deliveryId: string; onError: (message: string) => void }) {
  const { api } = useServices();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const url = URL.createObjectURL(await api.getDeliveryAttachment(deliveryId));
      const link = document.createElement("a");
      link.href = url;
      link.download = `report-${reportId}.pdf`;
      link.click();
      // 내려받기는 비동기로 시작하므로 주소를 바로 해제하면 취소될 수 있습니다(Safari).
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="small" variant="secondary" disabled={busy} onClick={() => void download()}>
      보낸 PDF 내려받기
    </Button>
  );
}

/** SW-033 전달 현황(명세 05장, 04 F-RPT-08). 받는 사람은 화면에서 바꿀 수 없습니다. */
export function DeliveryStatus() {
  const { reportId = "" } = useParams();
  return <DeliveryStatusBody key={reportId} reportId={reportId} />;
}

function DeliveryStatusBody({ reportId }: { reportId: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  // "승인했습니다."는 승인 직후 한 번만 보입니다. 처음 받은 값을 들고 있다가 기록의 state를 지워 새로고침·뒤로가기에서 다시 보이지 않게 합니다.
  const [approved] = useState(() => (location.state as ReportListLocationState | null)?.approved === true);
  useEffect(() => {
    if (approved) navigate(location.pathname, { replace: true, state: null });
  }, [approved, navigate, location.pathname]);
  const { me } = useSession();
  const report = useReport(reportId);
  const deliveries = useReportDeliveries(reportId, approved);
  const resend = useResendReport(reportId);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<{ title: string; message: string } | null>(null);
  useChatScope({ reportId, reportDate: report.data?.reportDate ?? undefined });

  const data = deliveries.data;
  const canResend = data?.status === "DELIVERY_FAILED";
  /** 서버는 받는 사람을 고르지 않고, 횟수가 남은 실패 건을 모두 다시 보냅니다. 확인 창에 그 목록을 보여 줍니다. */
  const targets = data?.items.filter((item) => item.status === "DELIVERY_FAILED" && item.resendRemaining > 0) ?? [];

  const submit = () => {
    setFailure(null);
    resend.mutate(undefined, {
      onError: (error) => setFailure({ title: "다시 보내지 못했습니다", message: errorText(error) }),
      onSettled: () => setConfirming(false),
    });
  };

  return (
    <AppShell title="전달 현황" onBack={() => navigate(-1)}>
      {approved ? <Alert tone="success">승인했습니다.</Alert> : null}
      {deliveries.isPending ? (
        <ListState state="loading" />
      ) : !data ? (
        isInaccessible(deliveries.error) ? (
          <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
        ) : (
          <ListState state="error" onRetry={() => void deliveries.refetch()} />
        )
      ) : (
        <>
          {report.data ? (
            <section className="flex flex-wrap items-center gap-2" aria-label="보고서 요약">
              <strong>{report.data.recipient.name}</strong>
              <span className="text-meta text-fg-subtle">{formatKstDate(report.data.reportDate ?? report.data.createdAt)}</span>
              <Badge tone="gray">{REPORT_TYPE_LABEL[report.data.type]}</Badge>
              <Badge tone="information">{REPORT_STATUS_LABEL[data.status]}</Badge>
              {report.data.isTest ? <Badge tone="gray">테스트</Badge> : null}
            </section>
          ) : null}
          {failure ? (
            <Alert tone="danger" title={failure.title}>
              {failure.message}
            </Alert>
          ) : null}
          {data.items.length === 0 ? <Alert tone="info">{approved ? "보내는 중입니다. 잠시만 기다려 주세요." : "전달 기록이 없습니다."}</Alert> : null}
          {data.items.map((item) => (
            <Card key={item.id} title={whoText(item)} titleAs="h2" aside={<Badge tone={RESULT_TONE[item.status]}>{RESULT_LABEL[item.status]}</Badge>}>
              <InfoRows
                rows={[
                  { label: "채널", value: CHANNEL_LABEL[item.channel] },
                  { label: "전달 시각", value: item.deliveredAt ? formatKstDateTime(item.deliveredAt) : "" },
                  ...(item.status === "DELIVERY_FAILED" ? [{ label: "실패 사유", value: item.failureReason ? FAILURE_LABEL[item.failureReason] : "알 수 없음" }] : []),
                  { label: "재시도 횟수", value: `${Math.max(0, item.attemptCount - 1)}번` },
                  ...(item.audience === "GUARDIAN" ? [{ label: "보호자 열람 시각", value: item.readAt ? formatKstDateTime(item.readAt) : "아직 열람하지 않음" }] : []),
                ]}
              />
              {item.hasAttachment ? (
                <AttachmentButton reportId={reportId} deliveryId={item.id} onError={(message) => setFailure({ title: "PDF를 내려받지 못했습니다", message })} />
              ) : null}
              {canResend && item.status === "DELIVERY_FAILED" ? (
                <>
                  <p className="text-meta text-fg-subtle">남은 다시 보내기 {item.resendRemaining}번</p>
                  <Button block variant="primary" disabled={item.resendRemaining === 0 || resend.isPending} onClick={() => setConfirming(true)}>
                    다시 보내기
                  </Button>
                </>
              ) : null}
            </Card>
          ))}
          {data.items.some((item) => item.status === "PENDING") ? (
            <Button block variant="secondary" disabled={deliveries.isFetching} onClick={() => void deliveries.refetch()}>
              새로 고침
            </Button>
          ) : null}
          <ConfirmDialog open={confirming} title="다시 보낼까요?" confirmLabel="다시 보내기" onConfirm={submit} onCancel={() => setConfirming(false)} busy={resend.isPending} confirmDisabled={targets.length === 0}>
            <p>아래 실패한 건을 모두 다시 보냅니다.</p>
            <ul>
              {targets.map((item) => (
                <li key={item.id}>
                  {whoText(item)} · {CHANNEL_LABEL[item.channel]}
                </li>
              ))}
            </ul>
          </ConfirmDialog>
        </>
      )}
    </AppShell>
  );
}
