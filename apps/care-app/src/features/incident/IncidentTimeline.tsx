import type { TimelineEntry, TimelineNoteCreateRequest } from "@ai-care/contracts";
import { TIMELINE_NOTE_TEXT_MAX } from "@ai-care/contracts";
import { Alert, Badge, Button, ListState, TextArea, formatKstTime } from "@ai-care/ui";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { TIMELINE_LABEL } from "../reports/labels.js";
import { useAddTimelineNote, useIncidentTimeline } from "./queries.js";

// 사건 타임라인 영역(명세 03 F-INC-06, 05장 `ST-020` 9번·`ST-031` 6번·`ST-071` 사건 보고서 형태, 이슈 #178).
// 발송·도착·열람·조치·단계 전환·재확인 결과·119 접수를 시간순으로 보이고, 출처를 `[자동]`·`[입력]`으로 붙입니다.
// 메모 추가는 배정된 담당자가 씁니다(서버가 배정을 확인). 자동 기록을 고치는 곳은 두지 않습니다.

/** 줄 하나의 글. 메모는 담당자가 쓴 글을 그대로 붙입니다. */
export function timelineLine(entry: TimelineEntry): string {
  const label = TIMELINE_LABEL[entry.kind];
  const text = entry.kind === "NOTE" && typeof entry.detail.text === "string" ? entry.detail.text : null;
  const step = typeof entry.detail.step === "number" ? `${entry.detail.step}차` : null;
  return [label, step, text].filter((part): part is string => !!part).join(" · ");
}

/** 타임라인 줄 목록. 시각은 한국 시간 `HH:mm`입니다. */
export function TimelineEntries({ entries }: { entries: TimelineEntry[] }) {
  if (entries.length === 0) return <p className="text-fg-subtle">기록 없음</p>;
  return (
    <ol className="flex flex-col gap-2" aria-label="사건 타임라인">
      {entries.map((entry, i) => (
        <li key={`${entry.at}-${i}`} className="flex flex-wrap items-center gap-2">
          <span className="text-meta text-fg-subtle">{formatKstTime(entry.at)}</span>
          <Badge tone={entry.source === "INPUT" ? "primary" : "gray"}>
            {entry.source === "INPUT" ? "[입력]" : "[자동]"}
          </Badge>
          <span>{timelineLine(entry)}</span>
        </li>
      ))}
    </ol>
  );
}

/** 메모 입력란. 저장하면 비우고 타임라인을 다시 받습니다. */
function NoteForm({ incidentId }: { incidentId: string }) {
  const add = useAddTimelineNote(incidentId);
  const [text, setText] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const submit = () => {
    setFailure(null);
    const body: TimelineNoteCreateRequest = { text: text.trim() };
    add.mutate(body.text, {
      onSuccess: () => setText(""),
      onError: (error) => setFailure(error instanceof ApiError ? error.message : "잠시 뒤 다시 시도해 주세요."),
    });
  };
  return (
    <div className="flex flex-col gap-2">
      {failure ? (
        <Alert tone="danger" title="메모를 저장하지 못했습니다">
          {failure}
        </Alert>
      ) : null}
      <TextArea label="메모 추가" value={text} onChange={setText} maxLength={TIMELINE_NOTE_TEXT_MAX} hint="예: 14:35 전화, 미수신" rows={2} />
      <Button variant="secondary" disabled={text.trim() === "" || add.isPending} onClick={submit}>
        메모 저장
      </Button>
    </div>
  );
}

/** 타임라인을 받아 보여 줍니다. `canAddNote`면 아래에 메모 입력란을 둡니다. */
export function IncidentTimeline({ incidentId, canAddNote }: { incidentId: string; canAddNote: boolean }) {
  const timeline = useIncidentTimeline(incidentId);
  return (
    <div className="flex flex-col gap-3">
      {timeline.isPending ? (
        <ListState state="loading" />
      ) : timeline.isError && !timeline.data ? (
        <ListState state="error" onRetry={() => void timeline.refetch()} />
      ) : (
        <TimelineEntries entries={timeline.data ?? []} />
      )}
      {canAddNote ? <NoteForm incidentId={incidentId} /> : null}
    </div>
  );
}
