import type { TimelineEntry, TimelineNoteCreateRequest } from "@ai-care/contracts";
import { TIMELINE_NOTE_TEXT_MAX } from "@ai-care/contracts";
import { Alert, Badge, Button, ListState, TextArea, formatKstTime } from "@ai-care/ui";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { RECEIVER_ROLE_LABEL, RECHECK_RESULT_LABEL, TIMELINE_LABEL } from "../reports/labels.js";
import { useAddTimelineNote, useIncidentTimeline } from "./queries.js";

// 사건 타임라인 영역(명세 03 F-INC-06, 05장 `ST-020` 9번·`ST-031` 6번·`ST-071` 사건 보고서 형태, 이슈 #178).
// 발송·도착·열람·조치·단계 전환·재확인 결과·119 접수를 시간순으로 보이고, 출처를 `자동`·`입력` 칩으로 붙입니다.
// 같은 결과의 재확인이 이어지면 한 줄로 합쳐 `×횟수`로 보입니다(재확인은 주기마다 한 줄씩 쌓이기 때문).
// 같은 알림을 여러 사람에게 같은 분에 보낸 줄(예: 119 신고 알림을 생활지원사·사회복지사에게)은 한 줄로 합치고 받는 사람을 붙입니다(12/21 사용자 지적: 같은 줄이 두 번씩 보임).
// 메모 추가는 배정된 담당자가 씁니다(서버가 배정을 확인). 자동 기록을 고치는 곳은 두지 않습니다.

/** 줄 하나의 글. 메모는 담당자가 쓴 글을 그대로 붙입니다. 재확인은 결과를 같이 보입니다. */
export function timelineLine(entry: TimelineEntry): string {
  const label = TIMELINE_LABEL[entry.kind];
  const text = entry.kind === "NOTE" && typeof entry.detail.text === "string" ? entry.detail.text : null;
  const step = typeof entry.detail.step === "number" ? `${entry.detail.step}차` : null;
  const result = entry.kind === "RECHECK" ? recheckResultOf(entry) : null;
  return [label, step, result, text].filter((part): part is string => !!part).join(" · ");
}

function recheckResultOf(entry: TimelineEntry): string | null {
  const result = entry.detail.result;
  return typeof result === "string" ? (RECHECK_RESULT_LABEL[result] ?? null) : null;
}

/** 합친 줄: 같은 줄 안의 첫 기록, 합친 횟수, 마지막 기록 시각, 알림 줄이면 받는 사람 역할 이름(중복 없이) */
export interface TimelineRow {
  entry: TimelineEntry;
  count: number;
  lastAt: string;
  receivers: string[];
}

const PUSH_KINDS = new Set<TimelineEntry["kind"]>(["PUSH_SENT", "PUSH_DELIVERED", "PUSH_READ", "PUSH_FAILED"]);

function receiverOf(entry: TimelineEntry): string | null {
  const role = entry.detail.receiverRole;
  return typeof role === "string" ? (RECEIVER_ROLE_LABEL[role] ?? null) : null;
}

/** 같은 알림을 같은 분에 다른 사람에게 보낸 줄인지: 종류·알림 종류·단계·분이 같음 */
function isSamePush(a: TimelineEntry, b: TimelineEntry): boolean {
  return (
    PUSH_KINDS.has(a.kind) &&
    a.kind === b.kind &&
    a.detail.type === b.detail.type &&
    a.detail.step === b.detail.step &&
    formatKstTime(a.at) === formatKstTime(b.at)
  );
}

/** 바로 이어진 재확인 가운데 단계와 결과가 같은 것, 같은 분에 같은 알림을 여러 사람에게 보낸 것을 한 줄로 합칩니다. 다른 종류 줄이 사이에 있으면 합치지 않습니다. */
export function collapseTimeline(entries: readonly TimelineEntry[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const entry of entries) {
    const previous = rows[rows.length - 1];
    const receiver = receiverOf(entry);
    if (previous && entry.kind === "RECHECK" && previous.entry.kind === "RECHECK" && timelineLine(previous.entry) === timelineLine(entry)) {
      previous.count += 1;
      previous.lastAt = entry.at;
    } else if (previous && isSamePush(previous.entry, entry)) {
      if (receiver && !previous.receivers.includes(receiver)) previous.receivers.push(receiver);
    } else {
      rows.push({ entry, count: 1, lastAt: entry.at, receivers: receiver ? [receiver] : [] });
    }
  }
  return rows;
}

/** 타임라인 줄 목록. 시각은 한국 시간 `HH:mm`입니다. */
export function TimelineEntries({ entries }: { entries: TimelineEntry[] }) {
  if (entries.length === 0) return <p className="text-fg-subtle">기록 없음</p>;
  return (
    <ol className="flex flex-col gap-2" aria-label="사건 타임라인">
      {collapseTimeline(entries).map(({ entry, count, lastAt, receivers }, i) => (
        <li key={`${entry.at}-${i}`} className="flex flex-wrap items-center gap-2">
          <span className="text-meta text-fg-subtle">
            {formatKstTime(entry.at)}
            {count > 1 ? `~${formatKstTime(lastAt)}` : ""}
          </span>
          <Badge tone={entry.source === "INPUT" ? "primary" : "gray"}>{entry.source === "INPUT" ? "입력" : "자동"}</Badge>
          <span>
            {timelineLine(entry)}
            {receivers.length > 0 ? ` · ${receivers.join("·")}` : ""}
            {count > 1 ? ` ×${count}` : ""}
          </span>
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
      {/* 주 초록 버튼(12/21 사용자 결정: 연한 초록 secondary는 눌러도 되는지 잘 안 보임) */}
      <Button disabled={text.trim() === "" || add.isPending} onClick={submit}>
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
