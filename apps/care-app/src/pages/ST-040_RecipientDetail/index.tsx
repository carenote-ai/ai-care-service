import type { RecipientStaffDetail } from "@ai-care/contracts";
import { Alert, AppFrame, Badge, ButtonLink, ForbiddenNotice, Icon, ListState, StatusBadge, Tabs } from "@ai-care/ui";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isInaccessible } from "../../api/index.js";
import { useRecipientDetail } from "../../features/recipient/queries.js";
import { CARE_GROUP_LABEL } from "../../features/recipient/view.js";
import { genderLabel } from "../../features/incident/view.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { ActivityTab } from "./ActivityTab.js";
import { DeviceTab } from "./DeviceTab.js";
import { GuardianTab } from "./GuardianTab.js";
import { IncidentTab, ReportTab, VisitLogTab } from "./ListTabs.js";
import { OverviewTab } from "./OverviewTab.js";

const TAB_KEYS = ["overview", "activity", "visit-logs", "incidents", "reports", "devices", "guardians"] as const;
type TabKey = (typeof TAB_KEYS)[number];

/** 탭 위에 늘 보이는 이름·나이·상태·전화 */
function Who({ recipient }: { recipient: RecipientStaffDetail }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex flex-1 flex-col gap-1">
        <h2 className="flex flex-wrap items-baseline gap-2">
          <strong>{`${recipient.name} 님`}</strong>
          <span>{`${recipient.age}세 · ${genderLabel(recipient.gender)}`}</span>
        </h2>
        <p className="flex flex-wrap items-center gap-2">
          <StatusBadge level={recipient.level} />
          <Badge tone="gray">{CARE_GROUP_LABEL[recipient.careGroup]}</Badge>
          {recipient.phone ? <span>{recipient.phone}</span> : null}
        </p>
      </div>
      {recipient.phone ? (
        <ButtonLink size="medium" href={`tel:${recipient.phone}`} aria-label="전화 걸기">
          <Icon name="call" />
        </ButtonLink>
      ) : null}
    </div>
  );
}

/** `SW-051`에서 수정을 저장하고 올 때 싣는 안내(#1052) */
export interface RecipientDetailLocationState {
  saved?: "updated";
}

/**
 * ST-040 대상자 상세 (명세 05장, 02 F-RCP-05). 생활지원사·사회복지사가 함께 씁니다. 상세 주소는 보여 주지 않습니다.
 * "보고서에 질문" 버튼은 #199가 더합니다.
 */
export function RecipientDetail() {
  const navigate = useNavigate();
  const { recipientId = "" } = useParams<{ recipientId: string }>();
  const { me } = useSession();
  const [params, setParams] = useSearchParams();
  const detail = useRecipientDetail(recipientId);
  useChatScope({ recipientId: detail.data?.id });
  const isSocialWorker = me?.role === "SOCIAL_WORKER";
  // 보호자 탭은 사회복지사에게만 보입니다(05장 ST-040, #958).
  const tab: TabKey = TAB_KEYS.find((key) => key === params.get("tab") && (key !== "guardians" || isSocialWorker)) ?? "overview";
  const saved = (useLocation().state as RecipientDetailLocationState | null)?.saved;
  const home = () => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start);

  return (
    <AppFrame title="대상자" onBack={() => navigate(-1)}>
      {detail.isPending ? (
        <ListState state="loading" />
      ) : !detail.data ? (
        isInaccessible(detail.error) ? (
          <ForbiddenNotice onHome={home} />
        ) : (
          <ListState state="error" onRetry={() => void detail.refetch()} />
        )
      ) : (
        <>
        {saved === "updated" ? <Alert tone="success">저장했습니다.</Alert> : null}
        <Who recipient={detail.data} />
        <Tabs<TabKey>
          scrollable
          label="대상자 정보"
          current={tab}
          onSelect={(key) => setParams({ tab: key }, { replace: true })}
          items={[
            { key: "overview", label: "개요", content: <OverviewTab recipient={detail.data} canAssign={me?.role === "SOCIAL_WORKER"} /> },
            { key: "activity", label: "활동", content: <ActivityTab recipientId={recipientId} /> },
            { key: "visit-logs", label: "안부확인", content: <VisitLogTab recipientId={recipientId} canEnter={me?.role === "CARE_WORKER"} /> },
            { key: "incidents", label: "사건", content: <IncidentTab recipientId={recipientId} /> },
            { key: "reports", label: "보고서", content: <ReportTab recipientId={recipientId} canList={me?.role === "SOCIAL_WORKER"} /> },
            { key: "devices", label: "기기", content: <DeviceTab recipientId={recipientId} canManage={me?.role === "CARE_WORKER"} /> },
            ...(isSocialWorker
              ? [{ key: "guardians" as const, label: "보호자", content: <GuardianTab recipientId={recipientId} recipientName={detail.data.name} /> }]
              : []),
          ]}
        />
        </>
      )}
    </AppFrame>
  );
}
