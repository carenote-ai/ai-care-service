import { Alert, Badge, Button, Card, ChoiceChips, formatKstDateTime, ListState, Modal, Tabs, TextInput } from "@ai-care/ui";
import { ValidationFailedDetails, type RecipientAssignment, type UserAbsence, type UserListItem } from "@ai-care/contracts";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { roleLabel } from "../../features/recipients/labels.js";
import type { RecipientSummary } from "../../features/recipients/summary.js";
import { useServices } from "../../session/SessionProvider.js";

/** 고치는 중인 배정 한 줄. 새로 더한 담당자는 저장하기 전까지 수신 가능 여부를 모릅니다(`null`). */
interface DraftRow {
  userId: string;
  name: string;
  role: RecipientAssignment["role"];
  alertPriority: 1 | 2 | null;
  isAlertReachable: boolean | null;
  /** 진행 중이거나 예정인 부재(F-RCP-06, #194). 새로 더한 담당자는 저장한 뒤에 보입니다(`null`). */
  absence: UserAbsence | null;
}

const PRIORITY_OPTIONS = [
  { value: "1", label: "1차" },
  { value: "2", label: "2차" },
  { value: "none", label: "없음" },
] as const;
type PriorityValue = (typeof PRIORITY_OPTIONS)[number]["value"];

/** "담당자 추가" 창의 역할 탭(이슈 #479). 처음에는 생활지원사를 고릅니다. */
type PickRole = Extract<RecipientAssignment["role"], "CARE_WORKER" | "SOCIAL_WORKER">;
const PICK_ROLES: ReadonlyArray<{ key: PickRole; label: string }> = [
  { key: "CARE_WORKER", label: "생활지원사" },
  { key: "SOCIAL_WORKER", label: "사회복지사" },
];

const PRIORITY_LABEL = { 1: "1차", 2: "2차" } as const;

const draftOf = (rows: RecipientAssignment[]): DraftRow[] =>
  rows.map(({ userId, name, role, alertPriority, isAlertReachable, absence }) => ({ userId, name, role, alertPriority, isAlertReachable, absence: absence ?? null }));

/** 배정 탭의 부재 표시(F-RCP-06, 부록 B 101번). 기간만 보이고 사유는 없습니다. */
function AbsenceCell({ absence }: { absence: UserAbsence | null }) {
  if (!absence) return <>-</>;
  return (
    <span className="flex flex-col gap-1">
      <Badge tone={absence.isActive ? "warning" : "information"}>{absence.isActive ? "부재 중" : "부재 예정"}</Badge>
      <span className="text-meta text-fg-subtle">
        {formatKstDateTime(absence.startsAt)} ~ {formatKstDateTime(absence.endsAt)}
      </span>
    </span>
  );
}

/** 400 `VALIDATION_FAILED`의 배정 사유 코드(#90 서버) → 화면 문구 */
function assignmentIssueText(reason: string, name: string | null): string {
  switch (reason) {
    case "primary_required":
      return "1차 담당자를 정해 주세요.";
    case "secondary_required":
      return "2차 담당자를 정해 주세요.";
    case "social_worker_required":
      return "사회복지사를 1명 이상 배정해 주세요.";
    case "user_not_assignable":
      return `${name ?? "담당자"}님은 배정할 수 없는 계정입니다(활성 생활지원사·사회복지사가 아님).`;
    case "agency_mismatch":
      return `${name ?? "담당자"}님은 대상자와 다른 기관 소속입니다.`;
    default:
      return "배정 내용을 확인해 주세요.";
  }
}

/** 저장 전에 화면에서 먼저 보는 규칙(F-RCP-03 3번). 서버가 다시 검사합니다. */
function draftProblems(rows: DraftRow[]): string[] {
  const problems: string[] = [];
  if (rows.length === 0) return ["담당자를 1명 이상 추가해 주세요."];
  if (!rows.some((r) => r.alertPriority === 1)) problems.push("1차 담당자를 정해 주세요.");
  if (!rows.some((r) => r.alertPriority === 2)) problems.push("2차 담당자를 정해 주세요.");
  if (!rows.some((r) => r.role === "SOCIAL_WORKER")) problems.push("사회복지사를 1명 이상 배정해 주세요.");
  return problems;
}

export interface AssignmentTabProps {
  recipient: Pick<RecipientSummary, "id" | "agencyId">;
  assignments: RecipientAssignment[];
  onSaved: (next: RecipientAssignment[]) => void;
}

/**
 * `AD-042` 배정 탭(명세 02 F-RCP-03, 05장 9, 이슈 #91 할 일 2).
 * 담당자마다 긴급 알림 "수신 가능"·"수신 불가"를 보이고, 수신 불가인 담당자가 1·2차에 있으면 경고합니다.
 * 저장은 전체 교체(`PUT`)입니다. "담당자 추가"는 같은 기관의 활성 생활지원사·사회복지사 목록에서 고릅니다.
 * 후보 목록(`GET /users`)에는 수신 가능 여부가 없어, 새로 더한 담당자는 저장한 뒤에 수신 가능 여부가 보입니다(PR 본문).
 */
export function AssignmentTab({ recipient, assignments, onSaved }: AssignmentTabProps) {
  const { api } = useServices();
  const [draft, setDraft] = useState<DraftRow[]>(() => draftOf(assignments));
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<UserListItem[] | "loading" | "error">("loading");
  // 창 안에서 고른 역할 탭과 이름 검색어. 담당자를 추가해도 그대로 두고, 창을 다시 열 때만 처음으로 돌립니다.
  const [pickRole, setPickRole] = useState<PickRole>("CARE_WORKER");
  const [pickQuery, setPickQuery] = useState("");

  const dirty = JSON.stringify(draft.map((r) => [r.userId, r.alertPriority])) !== JSON.stringify(assignments.map((r) => [r.userId, r.alertPriority]));
  const unreachableInPriority = draft.filter((r) => r.alertPriority !== null && r.isAlertReachable === false);
  const unknownInPriority = draft.filter((r) => r.alertPriority !== null && r.isAlertReachable === null);

  function setPriority(userId: string, value: PriorityValue) {
    const priority = value === "none" ? null : (Number(value) as 1 | 2);
    // 1차·2차는 각 1명이므로, 다른 사람이 그 순서였으면 "없음"으로 돌립니다.
    setDraft((rows) => rows.map((r) => (r.userId === userId ? { ...r, alertPriority: priority } : priority !== null && r.alertPriority === priority ? { ...r, alertPriority: null } : r)));
    setSaved(false);
  }

  function remove(userId: string) {
    setDraft((rows) => rows.filter((r) => r.userId !== userId));
    setSaved(false);
  }

  function openPicker() {
    setPickRole("CARE_WORKER");
    setPickQuery("");
    setPicking(true);
    void loadCandidates();
  }

  async function loadCandidates() {
    setCandidates("loading");
    try {
      setCandidates(await api.listAssignableStaff());
    } catch {
      setCandidates("error");
    }
  }

  function add(user: UserListItem) {
    setDraft((rows) => [...rows, { userId: user.id, name: user.name, role: user.role, alertPriority: null, isAlertReachable: null, absence: null }]);
    setSaved(false);
  }

  async function save() {
    const found = draftProblems(draft);
    setProblems(found);
    setSaved(false);
    if (found.length > 0) return;
    setSaving(true);
    try {
      const next = await api.replaceRecipientAssignments(
        recipient.id,
        draft.map((r) => ({ userId: r.userId, alertPriority: r.alertPriority })),
      );
      setDraft(draftOf(next));
      onSaved(next);
      setSaved(true);
    } catch (error) {
      if (error instanceof ApiError && error.code === "VALIDATION_FAILED") {
        const details = ValidationFailedDetails.safeParse(error.details);
        const nameAt = (field: string) => {
          // 서비스 검사는 `assignments[0].userId`, 스키마 검사는 `assignments.0.userId`로 짚습니다.
          const match = /^assignments(?:\[(\d+)\]|\.(\d+))/.exec(field);
          const index = match?.[1] ?? match?.[2];
          return index === undefined ? null : (draft[Number(index)]?.name ?? null);
        };
        setProblems(details.success && details.data.fields.length > 0 ? details.data.fields.map((f) => assignmentIssueText(f.reason, nameAt(f.field))) : [error.message]);
      } else {
        // 409 `ASSIGNMENT_CONFLICT` 등은 서버 문구를 그대로 보입니다.
        setProblems([error instanceof ApiError ? error.message : "배정을 저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요."]);
      }
    } finally {
      setSaving(false);
    }
  }

  const assignedIds = new Set(draft.map((r) => r.userId));
  const pickable = Array.isArray(candidates) ? candidates.filter((u) => !assignedIds.has(u.id) && u.agencyId === recipient.agencyId) : [];
  // 이미 받은 후보 목록 안에서만 거릅니다(서버를 다시 부르지 않음). 앞뒤 공백은 무시하고 이름 일부가 맞으면 보입니다.
  const needle = pickQuery.trim().toLowerCase();
  const pickableIn = (role: PickRole) => pickable.filter((u) => u.role === role);
  const shownIn = (role: PickRole) => pickableIn(role).filter((u) => needle === "" || u.name.toLowerCase().includes(needle));

  function candidateList(role: PickRole, label: string) {
    const shown = shownIn(role);
    if (pickableIn(role).length === 0) return <ListState state="empty" emptyMessage={`추가할 수 있는 ${label}가 없습니다.`} />;
    if (shown.length === 0) return <ListState state="empty" emptyMessage="검색 결과가 없습니다." />;
    return (
      <ul aria-label={`추가할 수 있는 ${label}`} className="flex flex-col gap-2">
        {shown.map((u) => (
          <li key={u.id} className="flex items-center justify-between gap-4 border-b border-divider py-2">
            <span>
              <span className="font-bold">{u.name}</span> <span className="text-fg-subtle">{roleLabel(u.role)}</span>
            </span>
            <Button size="small" aria-label={`${u.name} 추가`} onClick={() => add(u)}>
              추가
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Card title="담당자 배정" titleAs="h2">
      <p className="text-meta text-fg-subtle">1차·2차는 서로 다른 담당자 각 1명이고, 사회복지사가 1명 이상 있어야 합니다. 저장하면 배정 전체를 이 목록으로 바꿉니다.</p>

      {unreachableInPriority.map((r) => (
        <Alert key={r.userId} tone="warning" title={`수신 불가인 담당자가 ${PRIORITY_LABEL[r.alertPriority as 1 | 2]}에 있습니다`}>
          {r.name}님은 지금 긴급 알림을 받을 수 없습니다(푸시 토큰 없음, 로그아웃, 앱 알림 꺼짐 가운데 하나). 이대로면 사건 알림이 곧바로 다음 단계로 넘어가고, 대상자를 운영 중으로 바꿀 수
          없습니다.
        </Alert>
      ))}
      {unknownInPriority.length > 0 ? (
        <Alert tone="info">새로 더한 담당자({unknownInPriority.map((r) => r.name).join(", ")})의 수신 가능 여부는 저장한 뒤에 보입니다.</Alert>
      ) : null}
      {problems.length > 0 ? (
        <Alert tone="danger" title="배정을 저장하지 못했습니다">
          <ul className="list-disc pl-6">
            {problems.map((p, i) => (
              <li key={`${i}-${p}`}>{p}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      {saved ? <Alert tone="success">배정을 저장했습니다.</Alert> : null}

      {draft.length === 0 ? (
        <ListState state="empty" emptyMessage="배정된 담당자가 없습니다. '담당자 추가'로 고르세요." />
      ) : (
        <table className="w-full text-left">
          <caption className="sr-only">배정된 담당자</caption>
          <thead className="border-b border-border text-meta text-fg-subtle">
            <tr>
              <th scope="col" className="py-2 pr-4">이름</th>
              <th scope="col" className="py-2 pr-4">역할</th>
              <th scope="col" className="py-2 pr-4">긴급 알림</th>
              <th scope="col" className="py-2 pr-4">부재</th>
              <th scope="col" className="py-2 pr-4">알림 순서</th>
              <th scope="col" className="py-2">
                <span className="sr-only">빼기</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {draft.map((r) => (
              <tr key={r.userId} className="border-b border-divider">
                <td className="py-2 pr-4 font-bold">{r.name}</td>
                <td className="py-2 pr-4">{roleLabel(r.role)}</td>
                <td className="py-2 pr-4">
                  {r.isAlertReachable === null ? (
                    <Badge tone="gray">저장 후 확인</Badge>
                  ) : r.isAlertReachable ? (
                    <Badge tone="information">수신 가능</Badge>
                  ) : (
                    <Badge tone="danger">수신 불가</Badge>
                  )}
                </td>
                <td className="py-2 pr-4">
                  <AbsenceCell absence={r.absence} />
                </td>
                <td className="py-2 pr-4">
                  <ChoiceChips<PriorityValue>
                    label={`${r.name} 알림 순서`}
                    options={PRIORITY_OPTIONS}
                    value={r.alertPriority === null ? "none" : (String(r.alertPriority) as PriorityValue)}
                    onChange={(v) => setPriority(r.userId, v)}
                    disabled={saving}
                  />
                </td>
                <td className="py-2">
                  <Button variant="tertiary" size="small" aria-label={`${r.name} 빼기`} onClick={() => remove(r.userId)} disabled={saving}>
                    빼기
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="medium" onClick={openPicker} disabled={saving}>
          담당자 추가
        </Button>
        <Button size="medium" onClick={() => void save()} disabled={saving || !dirty}>
          {saving ? "저장하는 중" : "배정 저장"}
        </Button>
        {dirty ? (
          <Button
            variant="tertiary"
            size="medium"
            onClick={() => {
              setDraft(draftOf(assignments));
              setProblems([]);
            }}
            disabled={saving}
          >
            되돌리기
          </Button>
        ) : null}
      </div>

      <Modal open={picking} onClose={() => setPicking(false)} title="담당자 추가" size="md">
        <p className="text-meta text-fg-subtle">같은 기관의 활성 생활지원사·사회복지사입니다.</p>
        {candidates === "loading" ? <ListState state="loading" /> : null}
        {candidates === "error" ? <ListState state="error" errorMessage="담당자 목록을 불러오지 못했습니다." onRetry={() => void loadCandidates()} /> : null}
        {Array.isArray(candidates) ? (
          <>
            <TextInput label="이름 검색" type="search" value={pickQuery} onChange={(e) => setPickQuery(e.target.value)} placeholder="이름 일부" />
            <Tabs
              label="담당자 역할"
              current={pickRole}
              onSelect={setPickRole}
              items={PICK_ROLES.map(({ key, label }) => ({ key, label, content: candidateList(key, label) }))}
            />
          </>
        ) : null}
      </Modal>
    </Card>
  );
}
