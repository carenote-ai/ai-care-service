import { VISIT_LOG_ADMIN_FIELD_NAMES, VISIT_LOG_SENSITIVE_FIELD_NAMES, type VisitLogAdminDetail, type VisitLogListRecord, type VisitLogSensitiveView } from "@ai-care/contracts";
import { Alert, Button, InfoRows, ListState, Modal } from "@ai-care/ui";
import { useEffect, useState } from "react";
import { isForbidden } from "../../api/index.js";
import { VISIT_LOG_STATUS_LABEL, visitLogFieldLabel, visitLogValue } from "../../features/reports/labels.js";
import { RevealForm } from "../../features/reports/RevealForm.js";
import { useServices } from "../../session/SessionProvider.js";
import { dateOnlyText } from "./format.js";

type Load = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; detail: VisitLogAdminDetail };

/** 가린 칸 자리에 보이는 글자 */
export const MASKED_TEXT = "가려짐";

export interface VisitLogDetailModalProps {
  /** 연 줄. `null`이면 창을 닫습니다. */
  record: VisitLogListRecord | null;
  onClose: () => void;
}

/**
 * 안부확인 기록 한 건(`AD-063`). 관리자 상세(`GET /visit-logs/{id}`)에는 메모 원문과 건강 상세(체온·혈압) 칸이 없어 "가려짐"으로 보입니다.
 * "펼치기"는 사유를 받아 `POST /visit-logs/{id}/sensitive-views`를 부르고, 받은 값은 창을 닫으면 버립니다.
 * 읽기 전용이라 수정 버튼이 없습니다.
 */
export function VisitLogDetailModal({ record, onClose }: VisitLogDetailModalProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [revealed, setRevealed] = useState<VisitLogSensitiveView | null>(null);

  useEffect(() => {
    if (!record) return;
    let current = true;
    setLoad({ kind: "loading" });
    setRevealed(null);
    api.getAdminVisitLog(record.visitLogId).then(
      (detail) => {
        if (current) setLoad({ kind: "ready", detail });
      },
      (error: unknown) => {
        if (current) setLoad({ kind: "error", message: isForbidden(error) ? "이 기록을 볼 권한이 없습니다." : "안부확인 기록을 불러오지 못했습니다." });
      },
    );
    return () => {
      current = false;
    };
  }, [api, record]);

  return (
    <Modal
      open={record !== null}
      onClose={onClose}
      size="lg"
      title={record ? `안부확인 · ${record.recipient.name} · ${dateOnlyText(record.visitDate)}` : "안부확인"}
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
              label="안부확인 항목"
              rows={[
                { label: "상태", value: VISIT_LOG_STATUS_LABEL[load.detail.status] },
                ...VISIT_LOG_ADMIN_FIELD_NAMES.map((name) => ({
                  label: visitLogFieldLabel(name),
                  value: name === "visitDate" && load.detail.fields.visitDate ? dateOnlyText(load.detail.fields.visitDate) : visitLogValue(name, load.detail.fields[name]),
                })),
              ]}
            />
            <section className="flex flex-col gap-2" aria-label="민감 항목">
              <h3 className="font-bold text-fg-strong">민감 항목</h3>
              <InfoRows
                label="민감 항목"
                rows={VISIT_LOG_SENSITIVE_FIELD_NAMES.map((name) => ({
                  label: visitLogFieldLabel(name),
                  value: revealed ? visitLogValue(name, revealed.fields[name]) : MASKED_TEXT,
                }))}
              />
              {revealed ? null : (
                <>
                  <Alert tone="info">메모 원문과 건강 상세(체온·혈압)는 가려져 있습니다. 펼치려면 사유를 적어 주세요.</Alert>
                  <RevealForm onReveal={async (reason) => setRevealed(await api.revealVisitLogSensitive(load.detail.visitLogId, reason))} />
                </>
              )}
            </section>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
