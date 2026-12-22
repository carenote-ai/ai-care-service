import { AssignmentSelfRequiredDetails, ValidationFailedDetails, type AssignableStaffItem, type RecipientAssignmentsReplaceRequest } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, Checkbox, ChoiceChips, ForbiddenNotice, ListState } from "@ai-care/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiError, isInaccessible } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { assigneeRole } from "../../features/recipient/view.js";
import { MANAGED_RECIPIENTS_KEY, useAssignableStaff, useCurrentAssignments } from "../../features/recipientManage/queries.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** `SW-051` 등록 저장 뒤 이 화면으로 올 때 싣는 안내 */
export interface StaffAssignmentLocationState {
  created?: boolean;
}

const UNREACHABLE_WARNING = "이 담당자는 긴급 알림을 받을 수 없어 운영을 시작할 수 없습니다. 앱의 알림 권한을 켜도록 알려 주세요.";

/** 서버의 400 `VALIDATION_FAILED` 사유 → 화면 문구 */
const REASON_TEXT: Record<string, string> = {
  primary_required: "1차 담당자를 고르세요.",
  secondary_required: "2차 담당자를 고르세요.",
  social_worker_required: "사회복지사가 1명 이상 있어야 합니다.",
  user_not_assignable: "배정할 수 없는 사람이 있습니다. 목록을 새로 불러와 다시 골라 주세요.",
  agency_mismatch: "다른 기관의 사람은 배정할 수 없습니다.",
};

function saveErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return "저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
  if (error.code === "ASSIGNMENT_CONFLICT") return "1차와 2차에 같은 사람을 넣을 수 없습니다.";
  if (error.code === "VALIDATION_FAILED") {
    if (AssignmentSelfRequiredDetails.safeParse(error.details).success) return "본인은 배정에서 빠질 수 없습니다.";
    const details = ValidationFailedDetails.safeParse(error.details);
    const texts = details.success ? [...new Set(details.data.fields.map((f) => REASON_TEXT[f.reason] ?? "선택한 담당자를 확인해 주세요."))] : [];
    return texts.length > 0 ? texts.join(" ") : "선택한 담당자를 확인해 주세요.";
  }
  return error.message;
}

const personLabel = (person: AssignableStaffItem, selfId: string) =>
  `${person.name}${person.userId === selfId ? " (본인)" : ""} · ${person.role === "SOCIAL_WORKER" ? "사회복지사" : "생활지원사"}${person.isAlertReachable ? "" : " · 수신 불가"}`;

/**
 * SW-052 담당자 배정(명세 05장 SW-052, 02 F-RCP-03 1·5번, 부록 B 356번 `[제안]`, 권한 확대는 보안 확인 전, 이슈 #957).
 * 들어오는 곳은 `SW-051` 등록 저장 직후와 `ST-040` 개요의 "담당자 배정"입니다.
 * 위쪽에 지금 배정을, 아래에서 1차·2차와 함께 볼 담당자를 고릅니다. 후보는 같은 기관의 활성 생활지원사·사회복지사이고 전화번호는 보이지 않습니다.
 * 처음 배정할 때(1·2차가 없을 때) 2차는 본인으로 채워 둡니다. 본인은 목록에서 뺄 수 없습니다(서버도 400 `self_required`로 막음).
 * 1·2차에 "수신 불가"인 사람을 넣으면 경고만 보이고 저장은 막지 않습니다.
 */
export function StaffAssignment() {
  const { recipientId = "" } = useParams<{ recipientId: string }>();
  const navigate = useNavigate();
  const created = (useLocation().state as StaffAssignmentLocationState | null)?.created === true;
  const { api } = useServices();
  const { me } = useSession();
  const selfId = me?.id ?? "";
  const queryClient = useQueryClient();
  const current = useCurrentAssignments(recipientId);
  const staff = useAssignableStaff(recipientId);
  const [primaryId, setPrimaryId] = useState<string | null>(null);
  const [secondaryId, setSecondaryId] = useState<string | null>(null);
  const [members, setMembers] = useState<ReadonlySet<string>>(new Set());
  const [ready, setReady] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 지금 배정이 오면 한 번만 채웁니다. 1·2차가 하나도 없으면 처음 배정으로 보고 2차를 본인으로 둡니다.
  useEffect(() => {
    if (ready || !current.data || selfId === "") return;
    const primary = current.data.find((a) => a.alertPriority === 1)?.userId ?? null;
    const secondary = current.data.find((a) => a.alertPriority === 2)?.userId ?? null;
    const isFirst = primary === null && secondary === null;
    setPrimaryId(primary);
    setSecondaryId(isFirst ? selfId : secondary);
    setMembers(new Set(current.data.filter((a) => a.alertPriority === null).map((a) => a.userId)));
    setReady(true);
  }, [current.data, ready, selfId]);

  const toList = () => navigate(ROUTES.socialWorkerRecipients);
  const title = "담당자 배정";

  if (current.isError || staff.isError) {
    const error = current.error ?? staff.error;
    return (
      <AppShell title={title} onBack={toList}>
        {isInaccessible(error) ? (
          <ForbiddenNotice onHome={toList}>배정된 대상자만 담당자를 배정할 수 있습니다.</ForbiddenNotice>
        ) : (
          <ListState
            state="error"
            errorMessage="담당자 정보를 불러오지 못했습니다."
            onRetry={() => {
              void current.refetch();
              void staff.refetch();
            }}
          />
        )}
      </AppShell>
    );
  }
  if (!current.data || !staff.data || !ready) {
    return (
      <AppShell title={title} onBack={toList}>
        <ListState state="loading" />
      </AppShell>
    );
  }

  const candidates = staff.data;
  const byId = new Map(candidates.map((p) => [p.userId, p]));
  const options = candidates.map((p) => ({ value: p.userId, label: personLabel(p, selfId) }));
  const unreachableChosen = [primaryId, secondaryId].filter((id): id is string => id !== null && byId.get(id)?.isAlertReachable === false);
  const others = candidates.filter((p) => p.userId !== primaryId && p.userId !== secondaryId);

  function toggleMember(userId: string, on: boolean) {
    setMembers((prev) => {
      const next = new Set(prev);
      if (on) next.add(userId);
      else next.delete(userId);
      return next;
    });
  }

  function bodyOf(primary: string, secondary: string): RecipientAssignmentsReplaceRequest {
    // 본인은 늘 넣습니다. 1·2차로 고른 사람은 순서 없는 배정에서 뺍니다.
    const rest = [...new Set([...members, selfId])].filter((id) => id !== primary && id !== secondary && byId.has(id));
    return {
      assignments: [
        { userId: primary, alertPriority: 1 },
        { userId: secondary, alertPriority: 2 },
        ...rest.map((userId) => ({ userId, alertPriority: null })),
      ],
    };
  }

  async function onSave() {
    if (saving) return;
    setFormError(null);
    if (primaryId === null || secondaryId === null) {
      setFormError(primaryId === null ? "1차 담당자를 고르세요." : "2차 담당자를 고르세요.");
      return;
    }
    if (primaryId === secondaryId) {
      setFormError("1차와 2차에 같은 사람을 넣을 수 없습니다.");
      return;
    }
    setSaving(true);
    try {
      await api.replaceRecipientAssignments(recipientId, bodyOf(primaryId, secondaryId));
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["recipients"] }), queryClient.invalidateQueries({ queryKey: [MANAGED_RECIPIENTS_KEY] })]);
      navigate(ROUTES.recipient(recipientId), { replace: true });
    } catch (error) {
      setFormError(saveErrorText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell title={title} onBack={toList}>
      {created ? (
        <Alert tone="success" title="등록했습니다">
          담당자를 배정해 주세요.
        </Alert>
      ) : null}
      {formError ? (
        <Alert tone="danger" title="저장하지 못했습니다">
          {formError}
        </Alert>
      ) : null}

      <Card title="지금 배정" titleAs="h2">
        {current.data.length === 0 ? (
          <p>배정된 담당자가 없습니다.</p>
        ) : (
          <ul className="flex flex-col gap-1" aria-label="지금 배정">
            {current.data.map((a) => (
              <li key={a.userId} className="flex flex-wrap items-center gap-2">
                <span>{`${assigneeRole(a)} · ${a.name}${a.userId === selfId ? " (본인)" : ""}`}</span>
                {a.isAlertReachable ? null : <Badge tone="danger">수신 불가</Badge>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="담당자 고르기" titleAs="h2">
        <p className="text-meta text-fg-subtle">같은 기관의 활성 생활지원사·사회복지사입니다. 1차 담당자(생활지원사)를 고르세요.</p>
        <ChoiceChips label="1차 담당자" options={options} value={primaryId} onChange={setPrimaryId} />
        <ChoiceChips label="2차 담당자" options={options} value={secondaryId} onChange={setSecondaryId} />
        {unreachableChosen.length > 0 ? (
          <Alert tone="warning" title={`수신 불가: ${unreachableChosen.map((id) => byId.get(id)!.name).join(", ")}`}>
            {UNREACHABLE_WARNING}
          </Alert>
        ) : null}
        {/* KRDS는 `legend`를 화면에서 숨기므로 보이는 제목을 두고 묶음 이름으로 잇습니다. */}
        <div role="group" aria-labelledby="staff-assignment-members-title" className="flex flex-col gap-3">
          <p id="staff-assignment-members-title" className="font-bold text-fg-strong">
            함께 볼 담당자
          </p>
          {others.length === 0 ? <p className="text-meta text-fg-subtle">더 고를 사람이 없습니다.</p> : null}
          {others.map((p) =>
            p.userId === selfId ? (
              // 본인은 뺄 수 없습니다(빼기 버튼을 두지 않음, 05장 SW-052).
              <p key={p.userId}>{`${personLabel(p, selfId)} — 늘 함께 배정됩니다`}</p>
            ) : (
              <Checkbox key={p.userId} label={personLabel(p, selfId)} checked={members.has(p.userId)} onChange={(e) => toggleMember(p.userId, e.target.checked)} />
            ),
          )}
        </div>
      </Card>

      <div className="flex gap-4">
        <Button size="medium" onClick={() => void onSave()} disabled={saving}>
          {saving ? "저장하는 중" : "저장"}
        </Button>
        <Button variant="secondary" size="medium" onClick={toList} disabled={saving}>
          나중에
        </Button>
      </div>
    </AppShell>
  );
}
