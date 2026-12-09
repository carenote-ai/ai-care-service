import { Alert, Button, Card, ChoiceChips, ConfirmDialog, ForbiddenNotice, formatKstDateTime, ListState, TextArea } from "@ai-care/ui";
import { StaffRole, type AgencyOption, type Role, type UserListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";

// 화면 문구는 명세 01장 4-4의 한국어 이름입니다.
const ROLE_LABEL: Record<Role, string> = {
  CARE_WORKER: "생활지원사",
  SOCIAL_WORKER: "사회복지사",
  GUARDIAN: "보호자",
  ADMIN: "관리자",
  RECIPIENT: "돌봄 대상자",
};

/** 승인할 때 고를 수 있는 역할. 관리자·보호자는 두지 않습니다(이슈 #88 하지 말 것, contracts `StaffRole`). */
const APPROVE_ROLE_OPTIONS = StaffRole.options.map((value) => ({ value, label: ROLE_LABEL[value] }));

/** 반려 사유 글자 수. contracts `UserApprovalRequest`의 `reason` 최대값과 같습니다. */
const REASON_MAX = 500;

type ListLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: UserListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

type Decision =
  | { kind: "approve"; user: UserListItem; role: StaffRole | null }
  | { kind: "reject"; user: UserListItem; reason: string; touched: boolean };

type Notice = { tone: "success" | "warning" | "danger"; text: string };

function isStaffRole(role: Role): role is StaffRole {
  return StaffRole.safeParse(role).success;
}

/**
 * `AD-020` 가입 승인(명세 05장 9, 02 F-AUTH-02, 이슈 #88).
 * - 표는 승인 대기(`PENDING`) 신청만 보입니다(이름, 신청 역할, 기관, 신청 시각). 전화번호는 두지 않습니다(`AD-021`에서만 봄).
 *   로그인 ID는 목록 응답(`UserListItem`)에 없어 열을 두지 않았습니다(PR 본문).
 * - 승인: 역할을 확정(신청 역할에서 바꿀 수 있음)하고 확인 창을 거칩니다. 관리자 역할은 고를 수 없습니다.
 * - 반려: 사유를 적어야 확인 버튼이 눌립니다(명세 05장 11).
 * - 다른 관리자가 먼저 처리해 409 `USER_STATUS_CONFLICT`가 오면 "이미 처리된 신청입니다"를 보이고 목록을 새로 받습니다.
 */
export function SignupApprovals() {
  const { api } = useServices();
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const [agencies, setAgencies] = useState<AgencyOption[] | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // 늦게 온 목록 응답이 새 목록이나 방금 처리한 결과를 덮지 않게 합니다.
  // - `generation`: `loadFirst`가 부를 때마다 1씩 올립니다. 세대가 바뀐 뒤 도착한 응답(더 보기 포함)은 버립니다.
  // - `processedAt`: 승인·반려에 성공한 신청과 그때의 `clock`. 요청을 보낸 뒤 처리된 줄은 응답에 있어도 넣지 않습니다.
  //   요청을 보내기 전에 처리된 줄은 서버를 믿습니다(반려 뒤 다시 신청하면 다시 `PENDING`으로 나타나야 하므로).
  const generation = useRef(0);
  const clock = useRef(0);
  const processedAt = useRef(new Map<string, number>());

  const pendingOnly = useCallback(
    (items: UserListItem[], startedAt: number) => items.filter((u) => u.status === "PENDING" && (processedAt.current.get(u.id) ?? -1) <= startedAt),
    [],
  );

  const loadFirst = useCallback(async () => {
    const gen = ++generation.current;
    const startedAt = clock.current;
    setList({ kind: "loading" });
    try {
      const page = await api.listPendingSignups();
      if (gen !== generation.current) return;
      setList({ kind: "ready", items: pendingOnly(page.items, startedAt), nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch (error) {
      if (gen !== generation.current) return;
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api, pendingOnly]);

  useEffect(() => {
    void loadFirst();
    // 기관 이름은 보조 정보입니다. 못 받으면 기관 열만 "-"로 둡니다.
    api.listSignupAgencies().then(setAgencies, () => setAgencies([]));
  }, [api, loadFirst]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const gen = generation.current;
    const startedAt = clock.current;
    const cursor = list.nextCursor;
    setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: true, moreError: false } : latest));
    try {
      const page = await api.listPendingSignups(cursor);
      if (gen !== generation.current) return;
      // 기다리는 동안 처리해 뺀 줄이 있을 수 있으므로, 시작할 때가 아니라 지금의 목록에 붙입니다.
      setList((latest) => {
        if (latest.kind !== "ready") return latest;
        const known = new Set(latest.items.map((u) => u.id));
        const added = pendingOnly(page.items, startedAt).filter((u) => !known.has(u.id));
        return { ...latest, items: [...latest.items, ...added], nextCursor: page.nextCursor, loadingMore: false, moreError: false };
      });
    } catch {
      if (gen !== generation.current) return;
      setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: false, moreError: true } : latest));
    }
  }

  const agencyName = useMemo(() => new Map((agencies ?? []).map((a) => [a.id, a.name])), [agencies]);

  function openApprove(user: UserListItem) {
    setNotice(null);
    setDialogError(null);
    setDecision({ kind: "approve", user, role: isStaffRole(user.role) ? user.role : null });
  }

  function openReject(user: UserListItem) {
    setNotice(null);
    setDialogError(null);
    setDecision({ kind: "reject", user, reason: "", touched: false });
  }

  function closeDialog() {
    if (busy) return;
    setDecision(null);
    setDialogError(null);
  }

  async function submit() {
    if (!decision || busy) return;
    if (decision.kind === "approve" && decision.role === null) return;
    const reason = decision.kind === "reject" ? decision.reason.trim() : "";
    if (decision.kind === "reject" && reason === "") {
      setDecision({ ...decision, touched: true });
      return;
    }
    setBusy(true);
    setDialogError(null);
    const { user } = decision;
    try {
      if (decision.kind === "approve") {
        const result = await api.decideSignup(user.id, { decision: "APPROVE", role: decision.role! });
        setNotice({ tone: "success", text: `${user.name}님을 ${ROLE_LABEL[result.role]}(으)로 승인했습니다.` });
      } else {
        await api.decideSignup(user.id, { decision: "REJECT", reason });
        setNotice({ tone: "success", text: `${user.name}님의 가입 신청을 반려했습니다.` });
      }
      processedAt.current.set(user.id, ++clock.current);
      setDecision(null);
      setList((current) => (current.kind === "ready" ? { ...current, items: current.items.filter((u) => u.id !== user.id) } : current));
    } catch (error) {
      if (error instanceof ApiError && error.code === "USER_STATUS_CONFLICT") {
        // 다른 관리자가 먼저 승인·반려했습니다. 지금 목록이 낡았으므로 처음부터 다시 받습니다.
        setDecision(null);
        setNotice({ tone: "warning", text: "이미 처리된 신청입니다. 목록을 새로 불러옵니다." });
        void loadFirst();
      } else if (error instanceof ApiError && error.status === 404) {
        setDecision(null);
        setNotice({ tone: "warning", text: "없는 신청입니다. 목록을 새로 불러옵니다." });
        void loadFirst();
      } else if (isForbidden(error)) {
        setDialogError("이 신청을 처리할 권한이 없습니다. 다른 기관의 신청일 수 있습니다.");
      } else {
        setDialogError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setBusy(false);
    }
  }

  const rejectReasonError = decision?.kind === "reject" && decision.touched && decision.reason.trim() === "" ? "반려 사유를 입력해 주세요." : undefined;

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">가입 승인</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Card
        title="승인 대기"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void loadFirst()} disabled={list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage="승인 대기 목록을 불러오지 못했습니다." onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadFirst()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {list.kind === "ready" && list.items.length === 0 && !list.nextCursor ? (
          <ListState
            state="empty"
            emptyMessage="승인을 기다리는 가입 신청이 없습니다."
            emptyAction={
              <Button variant="secondary" size="medium" onClick={() => void loadFirst()}>
                새로 고침
              </Button>
            }
          />
        ) : null}
        {list.kind === "ready" && (list.items.length > 0 || list.nextCursor) ? (
          <div className="flex flex-col gap-4">
            {list.items.length > 0 ? (
              <table className="w-full text-left">
                <caption className="sr-only">승인 대기 가입 신청</caption>
                <thead className="border-b border-border text-meta text-fg-subtle">
                  <tr>
                    <th scope="col" className="py-2 pr-4">이름</th>
                    <th scope="col" className="py-2 pr-4">신청 역할</th>
                    <th scope="col" className="py-2 pr-4">기관</th>
                    <th scope="col" className="py-2 pr-4">신청 시각</th>
                    <th scope="col" className="py-2">처리</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((u) => (
                    <tr key={u.id} className="border-b border-divider">
                      <th scope="row" className="py-2 pr-4 font-bold">{u.name}</th>
                      <td className="py-2 pr-4">{ROLE_LABEL[u.role]}</td>
                      <td className="py-2 pr-4">{u.agencyId ? (agencyName.get(u.agencyId) ?? "-") : "-"}</td>
                      <td className="py-2 pr-4">{u.appliedAt ? formatKstDateTime(u.appliedAt) : "-"}</td>
                      <td className="py-2">
                        <span className="flex flex-wrap gap-2">
                          <Button size="small" onClick={() => openApprove(u)} aria-label={`${u.name} 승인`}>
                            승인
                          </Button>
                          <Button variant="secondary" size="small" onClick={() => openReject(u)} aria-label={`${u.name} 반려`}>
                            반려
                          </Button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      <ConfirmDialog
        open={decision?.kind === "approve"}
        title="가입 승인"
        confirmLabel="승인"
        onConfirm={() => void submit()}
        onCancel={closeDialog}
        busy={busy}
        confirmDisabled={decision?.kind !== "approve" || decision.role === null}
      >
        {decision?.kind === "approve" ? (
          <div className="flex flex-col gap-4">
            <p>
              {decision.user.name}님의 신청 역할은 {ROLE_LABEL[decision.user.role]}입니다. 확정할 역할을 고르세요. 승인하면 바로 그 역할로 서비스를 쓸 수 있습니다.
            </p>
            <ChoiceChips
              label="확정할 역할"
              options={APPROVE_ROLE_OPTIONS}
              value={decision.role}
              disabled={busy}
              onChange={(role) => setDecision({ ...decision, role })}
            />
            {decision.role !== null && decision.role !== decision.user.role ? (
              <Alert tone="info">신청 역할과 다른 역할({ROLE_LABEL[decision.role]})로 승인합니다.</Alert>
            ) : null}
            {dialogError ? <Alert tone="danger">{dialogError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={decision?.kind === "reject"}
        title="가입 반려"
        confirmLabel="반려"
        tone="danger"
        onConfirm={() => void submit()}
        onCancel={closeDialog}
        busy={busy}
        confirmDisabled={decision?.kind !== "reject" || decision.reason.trim() === ""}
      >
        {decision?.kind === "reject" ? (
          <div className="flex flex-col gap-4">
            <p>{decision.user.name}님의 가입 신청을 반려합니다. 신청자는 승인 대기 화면에서 사유를 보고 고쳐 다시 신청할 수 있습니다.</p>
            <TextArea
              label="반려 사유 (필수)"
              value={decision.reason}
              maxLength={REASON_MAX}
              disabled={busy}
              required
              onChange={(reason) => setDecision({ ...decision, reason, touched: true })}
              hint="신청자에게 그대로 보입니다. 다른 사람의 개인정보를 적지 마세요."
              error={rejectReasonError}
            />
            {dialogError ? <Alert tone="danger">{dialogError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  );
}
