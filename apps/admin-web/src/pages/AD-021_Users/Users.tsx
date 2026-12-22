import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, ListState, Modal, Select, type BadgeTone } from "@ai-care/ui";
import { Role, UserStatus, type AgencyOption, type UserListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

// 화면 문구는 명세 01장 4-4의 한국어 이름입니다.
const ROLE_LABEL: Record<Role, string> = {
  CARE_WORKER: "생활지원사",
  SOCIAL_WORKER: "사회복지사",
  GUARDIAN: "보호자",
  ADMIN: "관리자",
  RECIPIENT: "돌봄 대상자",
};
const STATUS_LABEL: Record<UserStatus, string> = { PENDING: "승인 대기", ACTIVE: "사용 중", REJECTED: "반려", SUSPENDED: "정지" };
const STATUS_TONE: Record<UserStatus, BadgeTone> = { PENDING: "warning", ACTIVE: "success", REJECTED: "gray", SUSPENDED: "danger" };

/** 필터 선택지. 계정이 되지 않는 `RECIPIENT`는 뺍니다(`users` 표에 대상자를 두지 않음). */
const STATUS_OPTIONS = UserStatus.options.map((value) => ({ value, label: STATUS_LABEL[value] }));
const ROLE_OPTIONS = Role.options.filter((r) => r !== "RECIPIENT").map((value) => ({ value, label: ROLE_LABEL[value] }));

type ListLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: UserListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

type Action = { kind: "reset" | "suspend" | "resume"; user: UserListItem };
type Notice = { tone: "success" | "warning" | "danger"; text: string };

const ACTION_COPY = {
  reset: { title: "임시 비밀번호 초기화", confirm: "초기화" },
  suspend: { title: "계정 정지", confirm: "정지" },
  resume: { title: "정지 해제", confirm: "해제" },
} as const;

/**
 * `AD-021` 사용자 목록(명세 05장 9, 02 F-AUTH-09, 이슈 #163).
 * - 표: 이름, 역할, 기관, 상태, 전화번호(담당자·보호자. 이 화면에서만 봄, 01장 3), 처리. `status`·`role` 필터는 서버(`GET /users`)가 거릅니다.
 * - 임시 비밀번호 초기화: 확인 뒤 창에 임시 비밀번호를 한 번만 보여 줍니다. 창을 닫으면 화면 어디에도 남지 않고 다시 볼 수 없습니다. 관리자가 직접 전달합니다.
 * - 정지·해제: 확인 창을 거칩니다. 1·2차로 배정된 계정은 409 `USER_HAS_ALERT_ASSIGNMENT`로 막히고, 배정을 먼저 바꾸라고 안내합니다.
 * - 정지는 `ACTIVE` 계정만, 해제는 `SUSPENDED`만, 초기화는 `ACTIVE`만 누를 수 있습니다. 자기 줄에는 정지·초기화 버튼이 없습니다(서버도 409). 서버도 같은 검사를 합니다.
 */
export function Users() {
  const { api } = useServices();
  const { me } = useSession();
  const [status, setStatus] = useState<UserStatus | "">("");
  const [role, setRole] = useState<Role | "">("");
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const [agencies, setAgencies] = useState<AgencyOption[] | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  /** 방금 초기화한 임시 비밀번호. 창을 닫으면 지웁니다(상태 밖 어디에도 두지 않음). */
  const [issued, setIssued] = useState<{ name: string; password: string } | null>(null);
  /** 늦게 온 응답이 새 필터의 목록을 덮지 않게 합니다. */
  const generation = useRef(0);

  const loadFirst = useCallback(async () => {
    const gen = ++generation.current;
    setList({ kind: "loading" });
    try {
      const page = await api.listUsers({ status: status || undefined, role: role || undefined });
      if (gen !== generation.current) return;
      setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch (error) {
      if (gen !== generation.current) return;
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api, status, role]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  useEffect(() => {
    // 기관 이름은 보조 정보입니다. 못 받으면 기관 열만 "-"로 둡니다.
    api.listSignupAgencies().then(setAgencies, () => setAgencies([]));
  }, [api]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const gen = generation.current;
    const cursor = list.nextCursor;
    setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: true, moreError: false } : latest));
    try {
      const page = await api.listUsers({ status: status || undefined, role: role || undefined }, cursor);
      if (gen !== generation.current) return;
      setList((latest) => {
        if (latest.kind !== "ready") return latest;
        const known = new Set(latest.items.map((u) => u.id));
        return { ...latest, items: [...latest.items, ...page.items.filter((u) => !known.has(u.id))], nextCursor: page.nextCursor, loadingMore: false, moreError: false };
      });
    } catch {
      if (gen !== generation.current) return;
      setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: false, moreError: true } : latest));
    }
  }

  const agencyName = useMemo(() => new Map((agencies ?? []).map((a) => [a.id, a.name])), [agencies]);

  function open(kind: Action["kind"], user: UserListItem) {
    setNotice(null);
    setDialogError(null);
    setAction({ kind, user });
  }

  function closeDialog() {
    if (busy) return;
    setAction(null);
    setDialogError(null);
  }

  async function submit() {
    if (!action || busy) return;
    setBusy(true);
    setDialogError(null);
    const { user, kind } = action;
    try {
      const result = await api.actOnUser(user.id, { action: kind === "reset" ? "RESET_PASSWORD" : kind === "suspend" ? "SUSPEND" : "RESUME" });
      setAction(null);
      if (kind === "reset" && result.temporaryPassword) {
        setIssued({ name: user.name, password: result.temporaryPassword });
      } else {
        setNotice({ tone: "success", text: kind === "suspend" ? `${user.name}님의 계정을 정지했습니다.` : `${user.name}님의 정지를 해제했습니다.` });
      }
      setList((current) =>
        current.kind === "ready"
          ? { ...current, items: current.items.map((u) => (u.id === user.id ? { ...u, status: result.status, mustChangePassword: result.mustChangePassword } : u)) }
          : current,
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === "USER_HAS_ALERT_ASSIGNMENT") {
        setDialogError("1·2차 담당으로 배정된 계정은 정지할 수 없습니다. 대상자의 배정을 먼저 바꿔 주세요.");
      } else if (error instanceof ApiError && error.code === "USER_STATUS_CONFLICT") {
        // 다른 관리자가 먼저 바꿨거나 자기 자신입니다. 목록을 새로 받아 지금 상태를 보입니다.
        setAction(null);
        setNotice({ tone: "warning", text: "처리할 수 없는 상태입니다. 목록을 새로 불러옵니다." });
        void loadFirst();
      } else if (error instanceof ApiError && error.status === 404) {
        setAction(null);
        setNotice({ tone: "warning", text: "없는 계정입니다. 목록을 새로 불러옵니다." });
        void loadFirst();
      } else if (isForbidden(error)) {
        setDialogError("이 계정을 처리할 권한이 없습니다. 다른 기관의 계정일 수 있습니다.");
      } else {
        setDialogError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setBusy(false);
    }
  }

  const copy = action ? ACTION_COPY[action.kind] : null;

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">사용자</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Card
        title="전체 사용자"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void loadFirst()} disabled={list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        <div className="mb-4 flex flex-wrap gap-4">
          <Select
            label="상태"
            options={STATUS_OPTIONS}
            placeholder="전체"
            value={status}
            onChange={(e) => setStatus(e.target.value as UserStatus | "")}
          />
          <Select label="역할" options={ROLE_OPTIONS} placeholder="전체" value={role} onChange={(e) => setRole(e.target.value as Role | "")} />
        </div>
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage="사용자 목록을 불러오지 못했습니다." onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadFirst()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {list.kind === "ready" && list.items.length === 0 && !list.nextCursor ? (
          <ListState state="empty" emptyMessage="조건에 맞는 사용자가 없습니다." />
        ) : null}
        {list.kind === "ready" && (list.items.length > 0 || list.nextCursor) ? (
          <div className="flex flex-col gap-4">
            {list.items.length > 0 ? (
              <table className="w-full text-left">
                <caption className="sr-only">전체 사용자</caption>
                <thead className="border-b border-border text-meta text-fg-subtle">
                  <tr>
                    <th scope="col" className="py-2 pr-4">이름</th>
                    <th scope="col" className="py-2 pr-4">역할</th>
                    <th scope="col" className="py-2 pr-4">기관</th>
                    <th scope="col" className="py-2 pr-4">상태</th>
                    <th scope="col" className="py-2 pr-4">전화번호</th>
                    <th scope="col" className="py-2">처리</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((u) => (
                    <tr key={u.id} className="border-b border-divider">
                      <th scope="row" className="py-2 pr-4 font-bold">{u.name}</th>
                      <td className="py-2 pr-4">{ROLE_LABEL[u.role]}</td>
                      <td className="py-2 pr-4">{u.agencyId ? (agencyName.get(u.agencyId) ?? "-") : "-"}</td>
                      <td className="py-2 pr-4">
                        <span className="flex flex-wrap items-center gap-2">
                          <Badge tone={STATUS_TONE[u.status]}>{STATUS_LABEL[u.status]}</Badge>
                          {u.mustChangePassword ? <Badge tone="information">임시 비밀번호</Badge> : null}
                        </span>
                      </td>
                      <td className="py-2 pr-4">{u.phone ?? "-"}</td>
                      <td className="py-2">
                        <span className="flex flex-wrap gap-2">
                          {u.status === "ACTIVE" && u.id !== me?.id ? (
                            <Button variant="secondary" size="small" onClick={() => open("reset", u)} aria-label={`${u.name} 임시 비밀번호 초기화`}>
                              비밀번호 초기화
                            </Button>
                          ) : null}
                          {u.status === "ACTIVE" && u.role !== "ADMIN" && u.id !== me?.id ? (
                            <Button variant="secondary" size="small" onClick={() => open("suspend", u)} aria-label={`${u.name} 정지`}>
                              정지
                            </Button>
                          ) : null}
                          {u.status === "SUSPENDED" ? (
                            <Button variant="secondary" size="small" onClick={() => open("resume", u)} aria-label={`${u.name} 정지 해제`}>
                              정지 해제
                            </Button>
                          ) : null}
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
        open={action !== null}
        title={copy?.title ?? ""}
        confirmLabel={copy?.confirm ?? "확인"}
        tone={action?.kind === "suspend" ? "danger" : "default"}
        onConfirm={() => void submit()}
        onCancel={closeDialog}
        busy={busy}
      >
        {action ? (
          <div className="flex flex-col gap-4">
            {action.kind === "reset" ? (
              <p>
                {action.user.name}님의 비밀번호를 임시 비밀번호로 바꿉니다. 임시 비밀번호는 다음 창에 한 번만 보이고 다시 볼 수 없습니다. 본인에게 직접 전달해 주세요.
                {" "}이 사용자는 모든 기기에서 로그아웃되고, 임시 비밀번호로 로그인하면 새 비밀번호를 먼저 정해야 합니다.
              </p>
            ) : null}
            {action.kind === "suspend" ? (
              <p>{action.user.name}님의 계정을 정지합니다. 이 사용자는 모든 기기에서 로그아웃되고 정지를 풀 때까지 로그인할 수 없습니다.</p>
            ) : null}
            {action.kind === "resume" ? <p>{action.user.name}님의 정지를 해제합니다. 다시 로그인할 수 있습니다.</p> : null}
            {dialogError ? <Alert tone="danger">{dialogError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>

      <Modal
        open={issued !== null}
        onClose={() => setIssued(null)}
        title="임시 비밀번호"
        size="sm"
        actions={
          <Button onClick={() => setIssued(null)}>확인했습니다</Button>
        }
      >
        {issued ? (
          <div className="flex flex-col gap-4">
            <p>{issued.name}님의 임시 비밀번호입니다. 이 창을 닫으면 다시 볼 수 없습니다. 본인에게 직접 전달해 주세요.</p>
            <p className="text-big font-bold text-fg-strong">{issued.password}</p>
            <Alert tone="info">이 비밀번호로 로그인하면 새 비밀번호를 정하는 화면이 먼저 열립니다.</Alert>
          </div>
        ) : null}
      </Modal>
    </>
  );
}

