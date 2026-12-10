import { Alert, Badge, Button, ListState, Modal } from "@ai-care/ui";
import type { TimelineEntry } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { describeTimeline, formatKstSeconds } from "../../features/incidents/labels.js";
import { useServices } from "../../session/SessionProvider.js";

type Load = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; rows: TimelineEntry[] };

export interface IncidentTimelineProps {
  /** 열 사건. `null`이면 닫힌 상태 */
  incidentId: string | null;
  /** 표에서 열었으면 사건 번호. 주소로 열어 모르면 `null` */
  displayNo: string | null;
  onClose: () => void;
}

/**
 * 체인 타임라인 창(`AD-060`): 단계별 발송·도착·열람·조치 시각, 재확인 결과, 119 보류, 종료 수단을 시간순으로 보입니다(명세 05장 9, 03 F-INC-06).
 * 시각은 서버가 준 그대로 초까지 보입니다. 이름·주소는 서버가 주지 않습니다. 메모 추가(#178)는 없습니다.
 */
export function IncidentTimeline({ incidentId, displayNo, onClose }: IncidentTimelineProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  /** 요청 세대. 창을 닫거나 다른 사건을 열면 올려서, 앞선 요청(처음 불러오기·새로 고침)의 늦은 응답을 버립니다. */
  const generation = useRef(0);

  const fetchRows = useCallback(
    async (id: string) => {
      const gen = ++generation.current;
      const isCurrent = () => gen === generation.current;
      setLoad({ kind: "loading" });
      try {
        const rows = await api.getIncidentTimeline(id);
        if (isCurrent()) setLoad({ kind: "ready", rows });
      } catch (error) {
        if (!isCurrent()) return;
        const message =
          error instanceof ApiError && error.status === 404
            ? "없는 사건입니다."
            : isForbidden(error)
              ? "이 사건의 타임라인을 볼 권한이 없습니다."
              : "타임라인을 불러오지 못했습니다.";
        setLoad({ kind: "error", message });
      }
    },
    [api],
  );

  useEffect(() => {
    if (!incidentId) return;
    void fetchRows(incidentId);
    return () => {
      generation.current += 1;
    };
  }, [incidentId, fetchRows]);

  return (
    <Modal
      open={incidentId !== null}
      onClose={onClose}
      size="lg"
      title={displayNo ? `체인 타임라인 · ${displayNo}` : "체인 타임라인"}
      actions={
        <>
          <Button variant="secondary" size="medium" onClick={() => incidentId && void fetchRows(incidentId)} disabled={load.kind === "loading"}>
            새로 고침
          </Button>
          <Button size="medium" onClick={onClose}>
            닫기
          </Button>
        </>
      }
    >
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <Alert tone="danger">{load.message}</Alert> : null}
      {load.kind === "ready" && load.rows.length === 0 ? <ListState state="empty" emptyMessage="기록이 없습니다." /> : null}
      {load.kind === "ready" && load.rows.length > 0 ? (
        <ol className="flex flex-col gap-2" aria-label="체인 타임라인">
          {load.rows.map((row, index) => {
            const { title, notes } = describeTimeline(row);
            return (
              <li key={index} className="flex flex-wrap items-baseline gap-2 border-b border-divider py-2">
                <time dateTime={row.at} className="text-meta text-fg-subtle">
                  {formatKstSeconds(row.at)}
                </time>
                <span className="font-bold">{title}</span>
                {notes.map((note) => (
                  <span key={note} className="text-meta text-fg-subtle">
                    {note}
                  </span>
                ))}
                <Badge tone="gray" appearance="outline">
                  {row.source === "INPUT" ? "입력" : "자동"}
                </Badge>
              </li>
            );
          })}
        </ol>
      ) : null}
    </Modal>
  );
}
