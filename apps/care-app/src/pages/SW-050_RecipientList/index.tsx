import { Alert, Badge, Button, Card, ForbiddenNotice, Icon, ListState } from "@ai-care/ui";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { CARE_GROUP, RECIPIENT_STATUS } from "../../features/recipientManage/labels.js";
import { useManagedRecipients } from "../../features/recipientManage/queries.js";
import { ROUTES } from "../../routes.js";

/** 수정 뒤 목록으로 돌아올 때 `SW-051`이 실어 보내는 안내. 등록 뒤에는 `SW-052`로 갑니다(#957). */
export interface RecipientListLocationState {
  saved?: "updated";
}

/**
 * SW-050 대상자 목록(명세 05장 SW-050, 02 F-RCP-02 6번, 이슈 #485). 배정된 대상자를 운영 상태와 상관없이 모두 보여 줍니다.
 * 위쪽 "대상자 등록"과 줄을 누르면 `SW-051`입니다. 메뉴에는 두지 않고 `SW-010`의 "대상자 관리"에서 들어옵니다.
 * 준비 중인 줄에는 "남은 조건 n개"를 붙입니다. 값은 기본 목록의 `activationMissing`입니다(부록 B 356번 `[제안]`, #957).
 * 목록 응답에는 상세 주소·전화번호가 없습니다.
 */
export function RecipientList() {
  const navigate = useNavigate();
  const saved = (useLocation().state as RecipientListLocationState | null)?.saved;
  const list = useManagedRecipients();
  const items = list.data ?? [];
  const toHome = () => navigate(ROUTES.socialWorkerHome);

  return (
    <AppShell title="대상자 관리" onBack={toHome}>
      {saved === "updated" ? <Alert tone="success">저장했습니다.</Alert> : null}
      <div className="flex justify-end">
        <Button size="medium" onClick={() => navigate(ROUTES.newManagedRecipient)}>
          대상자 등록
        </Button>
      </div>
      {list.isPending ? (
        <ListState state="loading" />
      ) : list.isError && !list.data ? (
        isForbidden(list.error) ? (
          <ForbiddenNotice onHome={toHome} />
        ) : (
          <ListState state="error" onRetry={() => void list.refetch()} />
        )
      ) : items.length === 0 ? (
        <ListState
          state="empty"
          emptyMessage="등록한 대상자가 없습니다"
          emptyAction={
            <Button variant="secondary" size="medium" onClick={() => navigate(ROUTES.newManagedRecipient)}>
              대상자 등록
            </Button>
          }
        />
      ) : (
        <Card title={`대상자 ${items.length}명`} titleAs="h2">
          <ul className="flex flex-col">
            {items.map((item) => (
              <li key={item.id} className="border-b border-divider last:border-b-0">
                <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.editManagedRecipient(item.id)} aria-label={`${item.name} 대상자 수정`}>
                  <span className="flex items-center justify-between gap-3">
                    <strong>{item.name}</strong>
                    <Icon name="angle" className="cn-chevron" />
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone={RECIPIENT_STATUS[item.status].tone}>{RECIPIENT_STATUS[item.status].label}</Badge>
                    <Badge tone="gray">{CARE_GROUP[item.careGroup]}</Badge>
                    {item.status === "PREPARING" && item.activationMissing && item.activationMissing.length > 0 ? (
                      <Badge tone="warning">{`남은 조건 ${item.activationMissing.length}개`}</Badge>
                    ) : null}
                  </span>
                  <span className="text-meta text-fg-subtle">
                    {item.recipientCode} · {item.addressRegion}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </AppShell>
  );
}
