import { Button, Card, ConfirmDialog, Icon } from "@ai-care/ui";
import type { Role } from "@ai-care/contracts";
import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AppShell } from "../../components/AppShell.js";
import { APP_VERSION } from "../../config/env.js";
import { isNativeShell } from "../../config/platform.js";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";

export const ROLE_LABELS: Record<Role, string> = {
  CARE_WORKER: "생활지원사",
  SOCIAL_WORKER: "사회복지사",
  GUARDIAN: "보호자",
  ADMIN: "관리자",
  RECIPIENT: "돌봄 대상자",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-divider/50 py-3 first:pt-0 last:border-b-0 last:pb-0">
      <dt className="text-fg-subtle">{label}</dt>
      <dd className="text-right font-bold text-fg-strong">{children}</dd>
    </div>
  );
}

/** CM-060 내 정보(`P0` 부분). 정보 수정·비밀번호 변경은 #193(`P2`)입니다. */
export function MyInfo() {
  const { me, logout } = useSession();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!me) return null;

  async function doLogout() {
    setBusy(true);
    try {
      await logout();
      navigate(ROUTES.login, { replace: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppShell title="내 정보">
      <Card>
        <dl>
          <Row label="이름">{me.name}</Row>
          <Row label="역할">{ROLE_LABELS[me.role]}</Row>
          <Row label="소속 기관">{me.agencyName ?? "-"}</Row>
          <Row label="권한 상태">
            {/* 알림·절전 제외·방해 금지 예외는 #124의 네이티브 기능으로 읽습니다. PC 브라우저에서는 확인하지 않습니다. */}
            {isNativeShell() ? "확인 중" : "앱에서 확인합니다"}
          </Row>
          <Row label="앱 버전">{APP_VERSION}</Row>
        </dl>
      </Card>
      <Card>
        <Link className="flex items-center justify-between gap-3 font-bold text-fg-strong no-underline" to={ROUTES.terms}>
          <span>약관 보기</span>
          <Icon name="angle" className="cn-chevron" />
        </Link>
      </Card>
      <Button
        variant="secondary"
        block
        // 1·2차로 배정된 담당자는 확인 창을 먼저 거칩니다(F-AUTH-04 5번). 그 밖의 계정은 바로 로그아웃합니다.
        onClick={() => (me.hasAlertAssignment ? setConfirming(true) : void doLogout())}
      >
        로그아웃
      </Button>
      <ConfirmDialog
        open={confirming}
        title="로그아웃"
        confirmLabel="로그아웃"
        onConfirm={() => void doLogout()}
        onCancel={() => setConfirming(false)}
        busy={busy}
      >
        <p className="font-bold text-fg-strong">로그아웃하면 긴급 알림을 받을 수 없습니다.</p>
        <p>1·2차 담당으로 배정되어 있어, 로그아웃하면 사건이 났을 때 알림을 받지 못합니다.</p>
      </ConfirmDialog>
    </AppShell>
  );
}
