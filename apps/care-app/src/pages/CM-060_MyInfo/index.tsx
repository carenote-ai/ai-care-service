import { Button, Card, ConfirmDialog, Icon } from "@ai-care/ui";
import type { Role } from "@ai-care/contracts";
import { useState, type ReactNode } from "react";
import { useIsWide } from "../../features/reports/useIsWide.js";
import { Link, useNavigate } from "react-router-dom";
import { AppShell } from "../../components/AppShell.js";
import { APP_VERSION } from "../../config/env.js";
import { AbsenceCard } from "../../features/absence/AbsenceCard.js";
import { isStepDone, stepsFor } from "../../permissions/steps.js";
import { usePermissions } from "../../permissions/usePermissions.js";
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

const PERMISSION_LABELS = { notifications: "알림", battery: "절전 제외", dnd: "방해 금지 예외" } as const;

/** 알림·절전 제외·방해 금지 예외의 지금 상태. 누르면 `CM-040`. PC 브라우저에서는 확인하지 않습니다. */
function PermissionSummary({ role }: { role: Role }) {
  const { status } = usePermissions();
  if (status === null) return <>앱에서 확인합니다</>;
  return (
    <Link to={ROUTES.permissions} className="underline">
      {stepsFor(role)
        .map((step) => `${PERMISSION_LABELS[step]} ${isStepDone(step, status) ? "완료" : "미완료"}`)
        .join(", ")}
    </Link>
  );
}

/** CM-060 내 정보(`P0` 부분). 정보 수정·비밀번호 변경은 #193(`P2`)입니다. 생활지원사·사회복지사는 "부재 설정" 칸이 있습니다(F-RCP-06, #194). 보호자는 "어르신 추가"(`GD-040`, #1002)가 있습니다. */
export function MyInfo() {
  const { me, logout } = useSession();
  const navigate = useNavigate();
  const wide = useIsWide();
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
            <PermissionSummary role={me.role} />
          </Row>
          <Row label="앱 버전">{APP_VERSION}</Row>
        </dl>
      </Card>
      {me.role === "CARE_WORKER" || me.role === "SOCIAL_WORKER" ? <AbsenceCard /> : null}
      {/* 사회복지사의 통계(`SW-040`)는 모바일에서 이 안에서 엽니다. PC는 왼쪽 메뉴에 있습니다(명세 05장 1, 부록 B 64번). */}
      {me.role === "SOCIAL_WORKER" && !wide ? (
        <Card>
          <Link className="flex items-center justify-between gap-3 font-bold text-fg-strong no-underline" to={ROUTES.statistics}>
            <span>통계</span>
            <Icon name="angle" className="cn-chevron" />
          </Link>
        </Card>
      ) : null}
      {/* 보호자는 다른 어르신의 초대 코드를 받으면 여기서 `GD-040`으로 갑니다(명세 05장 `GD-040`, #1002). */}
      {me.role === "GUARDIAN" ? (
        <Card>
          <Link className="flex items-center justify-between gap-3 font-bold text-fg-strong no-underline" to={ROUTES.guardianLink}>
            <span>어르신 추가</span>
            <Icon name="angle" className="cn-chevron" />
          </Link>
        </Card>
      ) : null}
      <Card>
        <Link className="flex items-center justify-between gap-3 font-bold text-fg-strong no-underline" to={ROUTES.terms}>
          <span>약관 보기</span>
          <Icon name="angle" className="cn-chevron" />
        </Link>
      </Card>
      <Button
        block
        // 로그아웃은 주 동작이 아니라 회색(12/22 사용자 지적: 부재 설정과 같은 초록이라 위계가 없음)
        variant="secondary"
        className="cn-act-gray"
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
