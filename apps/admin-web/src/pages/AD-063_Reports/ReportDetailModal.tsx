import type { AdminReportDetail, ReportListItem, ReportSensitiveView } from "@ai-care/contracts";
import { Alert, Button, InfoRows, ListState, Modal } from "@ai-care/ui";
import { useEffect, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { ANOMALY_LABEL, REPORT_DELIVERY_LABEL, REPORT_REVIEW_LABEL, REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { RevealForm } from "../../features/reports/RevealForm.js";
import { ValueTree } from "../../features/reports/ValueTree.js";
import { useServices } from "../../session/SessionProvider.js";
import { reportDateText } from "./format.js";

type Load = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; detail: AdminReportDetail };

export interface ReportDetailModalProps {
  /** 연 줄. `null`이면 창을 닫습니다. */
  report: ReportListItem | null;
  onClose: () => void;
}

/**
 * 보고서 한 건(`AD-063`). 관리자 상세(`GET /reports/{id}`)는 서버가 건강 상세·감지 근거·메모 원문을 뺀 응답입니다.
 * "펼치기"는 사유를 받아 `POST /reports/{id}/sensitive-views`를 부르고, 받은 구성은 창을 닫으면 버립니다. 다시 열면 다시 사유를 받습니다.
 * 읽기 전용이라 수정·승인·반려 버튼이 없습니다.
 */
export function ReportDetailModal({ report, onClose }: ReportDetailModalProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [revealed, setRevealed] = useState<ReportSensitiveView | null>(null);

  useEffect(() => {
    if (!report) return;
    let current = true;
    setLoad({ kind: "loading" });
    setRevealed(null);
    api.getAdminReport(report.id).then(
      (detail) => {
        if (current) setLoad({ kind: "ready", detail });
      },
      (error: unknown) => {
        if (current) setLoad({ kind: "error", message: isForbidden(error) ? "이 보고서를 볼 권한이 없습니다." : "보고서를 불러오지 못했습니다." });
      },
    );
    return () => {
      current = false;
    };
  }, [api, report]);

  return (
    <Modal
      open={report !== null}
      onClose={onClose}
      size="lg"
      title={report ? `보고서 · ${report.recipient.name} · ${reportDateText(report)}` : "보고서"}
      actions={
        <Button size="medium" onClick={onClose}>
          닫기
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? <Alert tone="danger">{load.message}</Alert> : null}
        {load.kind === "ready" ? (
          <>
            <InfoRows
              label="보고서 정보"
              rows={[
                { label: "대상자", value: load.detail.recipient.name },
                { label: "날짜", value: reportDateText(load.detail) },
                { label: "종류", value: REPORT_TYPE_LABEL[load.detail.type] },
                { label: "상태", value: REPORT_REVIEW_LABEL[load.detail.status] },
                { label: "전달 결과", value: REPORT_DELIVERY_LABEL[load.detail.status] },
                { label: "이상 소견", value: load.detail.anomalyCodes.length > 0 ? [...new Set(load.detail.anomalyCodes)].map((code) => ANOMALY_LABEL[code]).join(", ") : "없음" },
              ]}
            />
            <section className="flex flex-col gap-2" aria-label="가린 본문">
              <h3 className="font-bold text-fg-strong">본문(민감 항목 가림)</h3>
              {load.detail.content ? <ValueTree sections={load.detail.content} label="가린 본문" /> : <p className="text-fg-subtle">보고서를 만드는 중이라 본문이 아직 없습니다.</p>}
            </section>
            {revealed ? (
              <section className="flex flex-col gap-2" aria-label="펼친 민감 항목">
                <h3 className="font-bold text-fg-strong">펼친 민감 항목</h3>
                {revealed.sections ? <ValueTree sections={revealed.sections} label="펼친 민감 항목" /> : <p className="text-fg-subtle">본문이 아직 없어 펼칠 내용이 없습니다.</p>}
              </section>
            ) : (
              <section className="flex flex-col gap-2" aria-label="가린 민감 항목">
                <h3 className="font-bold text-fg-strong">민감 항목</h3>
                <Alert tone="info">건강 상세·감지 근거·메모 원문은 가려져 있습니다. 펼치려면 사유를 적어 주세요.</Alert>
                <RevealForm onReveal={async (reason) => setRevealed(await api.revealReportSensitive(load.detail.id, reason))} />
              </section>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
