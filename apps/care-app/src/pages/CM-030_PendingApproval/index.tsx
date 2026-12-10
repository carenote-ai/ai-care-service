import { Alert, AppFrame, Button, Card, InfoRows, ListState } from "@ai-care/ui";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { ApiError, NetworkError, type Me } from "../../api/index.js";
import { ApprovalAlertButton, type ApprovalAlertButtonProps } from "../../features/signup/ApprovalAlertButton.js";
import { reapplyInitialValues } from "../../features/signup/form.js";
import { SignupForm, useAgencyOptions, type SignupSubmit } from "../../features/signup/SignupForm.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { ROLE_LABELS } from "../CM-060_MyInfo/index.js";

const STATUS_LABELS: Partial<Record<Me["status"], string>> = {
  PENDING: "승인 대기",
  REJECTED: "반려됨",
};

function refreshErrorMessage(error: unknown): string {
  if (error instanceof NetworkError || (error instanceof ApiError && error.status >= 500)) {
    return "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
  }
  return "상태를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** 신청 정보 요약. 전화번호와 로그인 ID는 내 정보 응답에 없어 싣지 않습니다. */
function ApplicationSummary({ me }: { me: Me }) {
  return (
    <Card title="신청 정보" titleAs="h2">
      <InfoRows
        label="신청 정보"
        rows={[
          { label: "이름", value: me.name },
          { label: "신청 역할", value: ROLE_LABELS[me.role] },
          { label: "소속 기관", value: me.agencyName ?? "-" },
          { label: "상태", value: STATUS_LABELS[me.status] ?? me.status },
        ]}
      />
    </Card>
  );
}

/** "다시 신청" 폼. 기관 목록을 받은 뒤(실패해도) 처음 값을 채워 그립니다. */
function Reapplication({ me, onDone, onCancel }: { me: Me; onDone: () => Promise<void>; onCancel: () => void }) {
  const { api } = useServices();
  const agencies = useAgencyOptions();
  if (agencies.isPending) return <ListState state="loading" />;
  async function onSubmit(submit: SignupSubmit) {
    if (submit.mode !== "reapply") return;
    await api.reapplySignup(submit.body);
    await onDone();
  }
  return (
    <SignupForm
      mode="reapply"
      initial={reapplyInitialValues(me, agencies.data ?? [])}
      submitLabel="다시 신청"
      busyLabel="신청 중"
      phoneHint="전화번호는 다시 입력해 주세요."
      onSubmit={onSubmit}
      onCancel={onCancel}
    />
  );
}

export interface PendingApprovalProps {
  /** 시험에서 "승인되면 알림 받기"의 플러그인·껍데기 여부를 바꿉니다. */
  alert?: ApprovalAlertButtonProps;
}

/**
 * CM-030 승인 대기 (명세 02 F-AUTH-01·02, 05장 CM-030).
 * 승인 대기: 안내 문구, 신청 정보 요약, 새로 고침, 로그아웃, "승인되면 알림 받기".
 * 반려: 반려 사유와 "다시 신청"(고친 값으로 `POST /users/me/reapplication`). 다시 내면 승인 대기로 돌아갑니다.
 */
export function PendingApproval({ alert }: PendingApprovalProps = {}) {
  const { me, destination, refresh, logout } = useSession();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [checking, setChecking] = useState(false);
  /** `pendingOnly`: 승인 대기일 때만 맞는 안내("아직 승인되지 않았습니다"). 새로 고침 결과가 반려면 보이지 않습니다. */
  const [notice, setNotice] = useState<{ tone: "danger" | "info" | "success" | "warning"; text: string; pendingOnly?: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);

  if (!me) return null;
  // 승인됐으면(새로 고침 뒤) 갈 곳으로 보냅니다.
  if (me.status !== "PENDING" && me.status !== "REJECTED") {
    return <Navigate to={destination ?? ROUTES.start} replace />;
  }

  async function check() {
    if (checking) return;
    setChecking(true);
    setNotice(null);
    try {
      const result = await refresh();
      if (result.kind === "route" && result.to === ROUTES.pendingApproval) {
        setNotice({ tone: "info", text: "아직 승인되지 않았습니다.", pendingOnly: true });
      }
    } catch (error) {
      setNotice({ tone: "danger", text: refreshErrorMessage(error) });
    } finally {
      setChecking(false);
    }
  }

  async function signOut() {
    setLeaving(true);
    try {
      await logout();
      navigate(ROUTES.login, { replace: true });
    } finally {
      setLeaving(false);
    }
  }

  const rejected = me.status === "REJECTED";

  if (rejected && editing) {
    return (
      <AppFrame title="다시 신청">
        <Reapplication
          me={me}
          onCancel={() => setEditing(false)}
          onDone={async () => {
            setEditing(false);
            try {
              await refresh();
              setNotice({ tone: "success", text: "다시 신청했습니다. 관리자 승인을 기다려 주세요." });
            } catch {
              // 다시 신청은 서버가 받았습니다. 반려 화면이 남아 있어도 다시 내지 않도록 접수 사실을 알립니다.
              setNotice({ tone: "warning", text: "다시 신청은 접수됐습니다. 새로 고침을 눌러 확인해 주세요." });
            }
          }}
        />
      </AppFrame>
    );
  }

  return (
    <AppFrame title="승인 대기">
      <div className="flex flex-col gap-4">
        {rejected ? (
          <Alert tone="warning" title="가입 신청이 반려되었습니다">
            <p>반려 사유: {me.rejectedReason ?? "사유가 없습니다."}</p>
            <p>내용을 고쳐 다시 신청할 수 있습니다.</p>
          </Alert>
        ) : (
          <Alert tone="info" title="관리자 승인을 기다리는 중입니다">
            승인되면 바로 앱을 쓸 수 있습니다.
          </Alert>
        )}
        {notice && !(notice.pendingOnly && rejected) ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
        <ApplicationSummary me={me} />
        {rejected ? (
          <Button block onClick={() => setEditing(true)}>
            다시 신청
          </Button>
        ) : null}
        <Button variant={rejected ? "secondary" : "primary"} block onClick={() => void check()} disabled={checking}>
          {checking ? "확인 중" : "새로 고침"}
        </Button>
        {rejected ? null : <ApprovalAlertButton {...alert} />}
        <Button variant="secondary" block onClick={() => void signOut()} disabled={leaving || checking}>
          로그아웃
        </Button>
      </div>
    </AppFrame>
  );
}
