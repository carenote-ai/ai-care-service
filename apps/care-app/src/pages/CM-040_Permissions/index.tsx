import { ActionBar, Alert, Badge, Button, Card, ListState } from "@ai-care/ui";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { isStaff, isStepDone, stepsFor, type PermissionStepId } from "../../permissions/steps.js";
import { usePermissions } from "../../permissions/usePermissions.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

const STEPS: Record<PermissionStepId, { title: string; why: string }> = {
  notifications: { title: "알림", why: "낙상 같은 긴급 상황을 알려 드리려면 알림이 켜져 있어야 합니다." },
  battery: { title: "절전 모드 제외", why: "절전 모드에서는 긴급 알림이 늦게 올 수 있습니다." },
  dnd: { title: "방해 금지 중 긴급 알림 허용", why: "방해 금지 상태에서도 긴급 알림이 울려야 합니다." },
};

/** CM-040 권한 설정 (명세 05장, F-AUTH-06). PC 브라우저는 이 화면을 건너뜁니다. */
export function Permissions() {
  const { permissions } = useServices();
  const { me } = useSession();
  const { status, refresh } = usePermissions();
  const navigate = useNavigate();
  const [failed, setFailed] = useState(false);
  if (!me) return null;
  const home = homeFor(me.role) ?? ROUTES.start;
  if (!permissions) return <Navigate to={home} replace />;

  const steps = stepsFor(me.role);
  const allDone = status !== null && steps.every((step) => isStepDone(step, status));

  async function request(step: PermissionStepId) {
    if (!permissions) return;
    setFailed(false);
    try {
      const device = permissions.device;
      if (step === "notifications") await device.requestNotifications();
      else if (step === "battery") await device.requestBatteryExemption();
      else await device.requestDndAccess();
      // 설정 화면에서 돌아온 값은 앱이 앞으로 돌아올 때 다시 읽습니다.
      await refresh();
    } catch {
      setFailed(true);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-4 p-4">
      <h1 className="text-title font-bold text-fg-strong">권한 설정</h1>
      {failed ? <Alert tone="warning">설정 화면을 열지 못했습니다. 휴대폰 설정에서 직접 켜 주세요.</Alert> : null}
      {status === null ? (
        <ListState state="loading" />
      ) : (
        steps.map((step, index) => {
          const done = isStepDone(step, status);
          return (
            <Card key={step} title={`${index + 1}/${steps.length} ${STEPS[step].title}`} titleAs="h2" aside={<Badge tone={done ? "success" : "warning"}>{done ? "완료" : "미완료"}</Badge>}>
              <div className="flex flex-col gap-3">
                <p className="text-fg-subtle">{STEPS[step].why}</p>
                {done ? null : (
                  <Button variant="secondary" block onClick={() => void request(step)} aria-label={`${STEPS[step].title} 설정하기`}>
                    설정하기
                  </Button>
                )}
              </div>
            </Card>
          );
        })
      )}
      {!isStaff(me.role) ? <Alert tone="info">알림이 늦게 오면 휴대폰 설정에서 이 앱을 절전 모드 대상에서 빼 주세요.</Alert> : null}
      <ActionBar>
        <Button block variant={allDone ? "primary" : "tertiary"} onClick={() => navigate(home, { replace: true })}>
          {allDone ? "홈으로" : "나중에"}
        </Button>
      </ActionBar>
    </main>
  );
}
