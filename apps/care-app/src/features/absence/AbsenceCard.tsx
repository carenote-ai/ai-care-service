import { Alert, Badge, Button, Card, ConfirmDialog, formatKstDateTime, TextInput } from "@ai-care/ui";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { checkAbsenceInput, localInputFromIso, type AbsenceInputProblem } from "./period.js";
import { useMyAbsence, useSaveAbsence } from "./queries.js";

// `CM-060` 내 정보의 "부재 설정" 칸(명세 02 F-RCP-06, 부록 B 101번 `[제안]`, #194). 생활지원사·사회복지사에게만 보입니다.
// 부재 중에도 알림은 계속 받습니다. 1차로 맡은 대상자에게 사건이 나면 2차 담당자에게도 기다리지 않고 바로 알립니다.

const PROBLEM_TEXT: Record<AbsenceInputProblem, string> = {
  startsAt: "시작 시각을 입력해 주세요.",
  endsAt: "끝 시각을 입력해 주세요.",
  order: "끝 시각은 시작 시각보다 뒤여야 합니다.",
};

function saveErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "VALIDATION_FAILED") return "끝 시각이 이미 지났습니다. 끝 시각을 다시 정해 주세요.";
  return "저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

export function AbsenceCard() {
  const query = useMyAbsence(true);
  const { set, clear } = useSaveAbsence();
  const absence = query.data ?? null;
  const [editing, setEditing] = useState(false);
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [problem, setProblem] = useState<AbsenceInputProblem | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);

  function startEdit() {
    setStartsAt(absence ? localInputFromIso(absence.startsAt) : "");
    setEndsAt(absence ? localInputFromIso(absence.endsAt) : "");
    setProblem(null);
    set.reset();
    setEditing(true);
  }

  function save() {
    const checked = checkAbsenceInput(startsAt, endsAt);
    if ("problem" in checked) {
      setProblem(checked.problem);
      return;
    }
    setProblem(null);
    set.mutate(checked.body, { onSuccess: () => setEditing(false) });
  }

  return (
    <Card>
      <section aria-labelledby="absence-title" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 id="absence-title" className="cn-card-title">
            부재 설정
          </h2>
          {absence ? <Badge tone={absence.isActive ? "warning" : "information"}>{absence.isActive ? "부재 중" : "부재 예정"}</Badge> : null}
        </div>
        <p className="text-fg-subtle">휴가처럼 알림을 바로 보기 어려운 기간을 정해 두면, 1차로 맡은 대상자에게 사건이 났을 때 2차 담당자에게도 바로 알립니다. 부재 중에도 알림은 계속 받습니다.</p>
        {query.isError ? <Alert tone="warning">부재 설정을 불러오지 못했습니다.</Alert> : null}
        {absence && !editing ? (
          <p className="font-bold text-fg-strong">
            {formatKstDateTime(absence.startsAt)} ~ {formatKstDateTime(absence.endsAt)}
          </p>
        ) : null}
        {!absence && !editing && query.isSuccess ? <p className="text-fg-subtle">설정한 부재가 없습니다.</p> : null}
        {editing ? (
          <>
            <TextInput
              label="시작"
              type="datetime-local"
              value={startsAt}
              onChange={(e) => setStartsAt(e.target.value)}
              error={problem === "startsAt" ? PROBLEM_TEXT.startsAt : undefined}
            />
            <TextInput
              label="끝"
              type="datetime-local"
              value={endsAt}
              onChange={(e) => setEndsAt(e.target.value)}
              error={problem === "endsAt" || problem === "order" ? PROBLEM_TEXT[problem] : undefined}
              hint="한국 시간 기준입니다. 끝 시각이 지나면 부재가 저절로 풀립니다."
            />
            {set.isError ? <Alert tone="danger">{saveErrorText(set.error)}</Alert> : null}
            <div className="flex gap-2">
              <Button variant="secondary" className="cn-act-gray flex-1" onClick={() => setEditing(false)} disabled={set.isPending}>
                취소
              </Button>
              <Button className="flex-1" onClick={save} disabled={set.isPending}>
                저장
              </Button>
            </div>
          </>
        ) : (
          // 버튼은 카드 폭을 채우고(둘이면 반씩), 주 동작은 주 초록·보조 동작은 회색 버튼(12/21 사용자 결정)
          <div className="flex gap-2">
            {absence ? (
              <Button variant="secondary" className="cn-act-gray flex-1" onClick={() => setConfirmingClear(true)}>
                부재 해제
              </Button>
            ) : null}
            <Button className="flex-1" onClick={startEdit} disabled={!query.isSuccess}>
              {absence ? "기간 바꾸기" : "부재 설정"}
            </Button>
          </div>
        )}
        {clear.isError ? <Alert tone="danger">해제하지 못했습니다. 잠시 뒤 다시 시도해 주세요.</Alert> : null}
      </section>
      <ConfirmDialog
        open={confirmingClear}
        title="부재 해제"
        confirmLabel="해제"
        onConfirm={() => clear.mutate(undefined, { onSettled: () => setConfirmingClear(false) })}
        onCancel={() => setConfirmingClear(false)}
        busy={clear.isPending}
      >
        <p>부재를 해제하면 다음 사건부터 1차 담당자로서 먼저 알림을 받습니다.</p>
      </ConfirmDialog>
    </Card>
  );
}
