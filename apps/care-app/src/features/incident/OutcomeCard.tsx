// 결과 분류 카드(명세 03 F-INC-04, 05장 ST-031·ST-020 대응 중, 이슈 #160). `ST-031` 사건 기록과 `ST-020`의 대응 중 상태가 같은 이 부품을 씁니다.
//
// - 칩을 고르면 바로 `PUT /incidents/{incidentId}/outcome`으로 저장합니다. 오탐을 고르면 사유 칩을 보여 주고, 사유를 고를 때 다시 저장합니다.
// - 저장 중에는 칩을 막습니다. 실패하면 고른 값을 저장 전 값으로 되돌리고 안내를 보입니다(403·409는 서버 `message`).
// - 칩을 누를 수 있는 사람: 그 대상자의 1·2차 배정자와 배정된 사회복지사. 그 밖에는 읽기만 합니다. 서버도 같은 판단으로 막습니다.
// - 조치가 오탐이면 결과는 오탐으로 잠기고 사유만 고릅니다(F-INC-04 5번).
// - 모델 출력이나 점수로 결과를 채우지 않습니다. 사람이 고른 값만 보냅니다(F-INC-04 7번).
// - 계정 경계: 화면이 사라진 뒤 늦게 도착한 응답은 화면을 바꾸지 않습니다(받아 둔 상세는 계정별 칸이라 다른 계정에 섞이지 않습니다).
import type { FalseAlarmReason, IncidentOutcome } from "@ai-care/contracts";
import { Alert, Card, ChoiceChips } from "@ai-care/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, type IncidentDetail } from "../../api/index.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { incidentQueryKey } from "./queries.js";
import { FALSE_ALARM_REASON_OPTIONS, OUTCOME_OPTIONS, isOutcomeLocked } from "./view.js";

const SAVE_FAILED_TEXT = "결과를 저장하지 못했습니다. 다시 골라 주세요.";

interface OutcomeValue {
  outcome: IncidentOutcome | null;
  falseAlarmReason: FalseAlarmReason | null;
}

/** 결과를 분류할 수 있는 끝난 사건인지(계약 `OutcomeClassifiableStatus`). 대응 중(`ST-020`)도 상태는 `RESOLVED`입니다. */
export function isClassifiable(detail: IncidentDetail): boolean {
  return detail.status === "RESOLVED" || detail.status === "DISMISSED";
}

/** 저장에 실패했을 때 보일 문구. 권한(403)·상태(409)는 서버가 준 문구를, 그 밖은 다시 고르라는 문구를 씁니다. */
export function outcomeFailureText(error: unknown): string {
  if (error instanceof ApiError && (error.status === 403 || error.status === 409) && error.message !== "") return error.message;
  return SAVE_FAILED_TEXT;
}

/**
 * 지금 로그인한 담당자가 결과를 저장할 수 있는지. 사회복지사는 배정된 대상자의 사건이면(상세를 볼 수 있으면) 저장하고,
 * 생활지원사는 그 대상자의 1·2차일 때만 저장합니다. 1·2차인지는 대상자 배정 목록에서 봅니다(목록을 못 받으면 읽기만).
 */
function useCanClassify(detail: IncidentDetail): boolean {
  const { api } = useServices();
  const { me } = useSession();
  const role = me?.role;
  const isCareWorker = role === "CARE_WORKER" && isClassifiable(detail);
  const assignments = useQuery({
    queryKey: ["recipientAssignments", me?.id ?? "", detail.recipient.id],
    queryFn: () => api.listRecipientAssignments(detail.recipient.id),
    enabled: isCareWorker && Boolean(me),
    staleTime: 60_000,
  });
  if (!isClassifiable(detail) || !me) return false;
  if (role === "SOCIAL_WORKER") return true;
  if (role !== "CARE_WORKER") return false;
  const mine = assignments.data?.find((a) => a.userId === me.id);
  return mine?.alertPriority === 1 || mine?.alertPriority === 2;
}

export function OutcomeCard({ detail }: { detail: IncidentDetail }) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const canClassify = useCanClassify(detail);
  const locked = isOutcomeLocked(detail);
  // 고른 값(저장 중이거나 저장 직후). 저장이 끝나도 받아 둔 상세가 새 값으로 바뀔 때까지(`base`와 다른 상세가 올 때까지) 이 값을 보여
  // 저장 전 값이 한 번 깜빡이지 않게 합니다. 실패하면 비워 저장 전 값으로 돌아갑니다.
  const [draft, setDraft] = useState<{ value: OutcomeValue; isSaving: boolean; base: IncidentDetail } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const saved: OutcomeValue = {
    outcome: locked ? "FALSE_ALARM" : (detail.outcome ?? null),
    falseAlarmReason: detail.falseAlarmReason ?? null,
  };
  const isSaving = draft?.isSaving ?? false;
  const shown = draft && (draft.isSaving || draft.base === detail) ? draft.value : saved;
  const accountId = me?.id ?? "";

  async function save(next: OutcomeValue) {
    if (next.outcome === null || isSaving) return;
    const base = detail;
    setDraft({ value: next, isSaving: true, base });
    setFailure(null);
    try {
      const updated = await api.saveIncidentOutcome(detail.id, { outcome: next.outcome, falseAlarmReason: next.falseAlarmReason });
      if (!alive.current) return;
      setDraft({ value: { outcome: updated.outcome ?? null, falseAlarmReason: updated.falseAlarmReason ?? null }, isSaving: false, base });
      queryClient.setQueryData<IncidentDetail>(incidentQueryKey(accountId, detail.id), updated);
    } catch (error) {
      if (!alive.current) return;
      setDraft(null);
      setFailure(outcomeFailureText(error));
    }
  }

  const isOutcomeDisabled = !canClassify || isSaving || locked;
  const isReasonDisabled = !canClassify || isSaving;
  return (
    <Card title="결과 분류" titleAs="h2">
      <ChoiceChips
        label="결과"
        options={OUTCOME_OPTIONS}
        value={shown.outcome}
        disabled={isOutcomeDisabled}
        onChange={(outcome) => {
          // 막힌 칩도 눌림 이벤트가 올 수 있어(접근성 도구 등) 여기서도 막습니다.
          if (!isOutcomeDisabled && outcome !== shown.outcome) void save({ outcome, falseAlarmReason: null });
        }}
      />
      {shown.outcome === "FALSE_ALARM" ? (
        <ChoiceChips
          label="오탐 사유"
          options={FALSE_ALARM_REASON_OPTIONS}
          // 넷이 한 줄에 들어가지 않아 두 칸씩 두 줄(12/21 사용자 결정)
          columns={2}
          value={shown.falseAlarmReason}
          disabled={isReasonDisabled}
          onChange={(falseAlarmReason) => {
            if (!isReasonDisabled && falseAlarmReason !== shown.falseAlarmReason) void save({ outcome: "FALSE_ALARM", falseAlarmReason });
          }}
        />
      ) : null}
      {shown.outcome === null ? <p className="text-fg-subtle">아직 결과가 기록되지 않았습니다.</p> : null}
      {isSaving ? <p className="text-fg-subtle">저장하는 중입니다</p> : null}
      {failure ? <Alert tone="danger">{failure}</Alert> : null}
    </Card>
  );
}
