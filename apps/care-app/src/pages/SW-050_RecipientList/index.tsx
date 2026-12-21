import { Badge, Button, Card, ForbiddenNotice, Icon, ListState } from "@ai-care/ui";
import { Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { CARE_GROUP, RECIPIENT_STATUS } from "../../features/recipientManage/labels.js";
import { useManagedRecipients } from "../../features/recipientManage/queries.js";
import { ROUTES } from "../../routes.js";
import { roleHome } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

/**
 * SW-050 대상자 목록(명세 05장 SW-050, 02 F-RCP-02 6번, 이슈 #485). 배정된 대상자를 운영 상태와 상관없이 모두 보여 줍니다.
 * 위쪽 "대상자 등록"은 `SW-051`, 줄을 누르면 `ST-040`입니다(05장 SW-050, 부록 B 356번, #1052). 메뉴에는 두지 않고 `SW-010`의 "대상자 관리"에서 들어옵니다.
 * 준비 중인 줄에는 "남은 조건 n개"를 붙입니다. 값은 기본 목록의 `activationMissing`입니다(부록 B 356번 `[제안]`, #957).
 * 목록 응답에는 상세 주소·전화번호가 없습니다.
 */
export function RecipientList() {
  const navigate = useNavigate();
  const list = useManagedRecipients();
  const items = list.data ?? [];
  const { me } = useSession();
  const toHome = () => navigate(roleHome(me?.role));

  // 사회복지사의 화면입니다. 다른 역할이 주소로 열면 "대상자 등록"과 목록 틀을 보이지 않고 안내만 보입니다(#1064).
  // 서버는 역할대로만 자료를 주지만, 생활지원사에게는 배정 목록이 200으로 와서 서버 응답만으로는 가릴 수 없습니다.
  if (me && me.role !== "SOCIAL_WORKER") {
    return (
      <AppShell title="대상자 관리" onBack={toHome}>
        <ForbiddenNotice onHome={toHome} />
      </AppShell>
    );
  }

  return (
    <AppShell title="대상자 관리" onBack={toHome}>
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
                <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.recipient(item.id)} aria-label={`${item.name} 대상자 상세`}>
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
