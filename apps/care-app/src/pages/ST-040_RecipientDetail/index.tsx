import { AppFrame, ButtonLink, Card, ForbiddenNotice, InfoRows, ListState, StatusBadge, Tabs } from "@ai-care/ui";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { useRecipientActivity, useRecipientDetail } from "../../features/recipient/queries.js";
import { CARE_GROUP_LABEL, assigneeRole } from "../../features/recipient/view.js";
import { useChatScope } from "../../features/reportChat/context.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";
import { ActivitySummaryView } from "./ActivitySummaryView.js";
import { ActivityTab } from "./ActivityTab.js";
import { DeviceTab } from "./DeviceTab.js";
import { IncidentTab, ReportTab, VisitLogTab } from "./ListTabs.js";

const TAB_KEYS = ["overview", "activity", "visit-logs", "incidents", "reports", "devices"] as const;
type TabKey = (typeof TAB_KEYS)[number];

function Overview({ recipientId }: { recipientId: string }) {
  const detail = useRecipientDetail(recipientId);
  const activity = useRecipientActivity(recipientId);
  const recipient = detail.data!;
  return (
    <>
      <Card title={`${recipient.name} 님`} aside={<StatusBadge level={recipient.level} />}>
        <InfoRows
          label="기본 정보"
          rows={[
            { label: "나이·성별", value: `${recipient.age}세 · ${recipient.gender}` },
            { label: "대상구분", value: CARE_GROUP_LABEL[recipient.careGroup] },
            ...recipient.assignees.map((assignee) => ({ label: assigneeRole(assignee), value: assignee.name })),
          ]}
        />
        {recipient.phone ? (
          <ButtonLink block href={`tel:${recipient.phone}`}>
            전화 걸기
          </ButtonLink>
        ) : null}
      </Card>
      <Card title="오늘 활동 요약">
        {activity.isPending ? (
          <ListState state="loading" />
        ) : activity.data ? (
          <ActivitySummaryView activity={activity.data} />
        ) : (
          <ListState state="error" onRetry={() => void activity.refetch()} />
        )}
      </Card>
    </>
  );
}

/**
 * ST-040 대상자 상세 (명세 05장, 02 F-RCP-05). 생활지원사·사회복지사가 함께 씁니다. 상세 주소는 보여 주지 않습니다.
 * 기기 탭의 "기기 추가"는 #658, "보고서에 질문" 버튼은 #199가 더합니다.
 */
export function RecipientDetail() {
  const navigate = useNavigate();
  const { recipientId = "" } = useParams<{ recipientId: string }>();
  const { me } = useSession();
  const [params, setParams] = useSearchParams();
  const detail = useRecipientDetail(recipientId);
  useChatScope({ recipientId: detail.data?.id });
  const tab: TabKey = TAB_KEYS.find((key) => key === params.get("tab")) ?? "overview";
  const home = () => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start);

  return (
    <AppFrame title="대상자 상세" onBack={() => navigate(-1)}>
      {detail.isPending ? (
        <ListState state="loading" />
      ) : !detail.data ? (
        isForbidden(detail.error) ? (
          <ForbiddenNotice onHome={home} />
        ) : (
          <ListState state="error" onRetry={() => void detail.refetch()} />
        )
      ) : (
        <Tabs<TabKey>
          label="대상자 정보"
          current={tab}
          onSelect={(key) => setParams({ tab: key }, { replace: true })}
          items={[
            { key: "overview", label: "개요", content: <Overview recipientId={recipientId} /> },
            { key: "activity", label: "활동", content: <ActivityTab recipientId={recipientId} /> },
            { key: "visit-logs", label: "안부확인", content: <VisitLogTab recipientId={recipientId} canEnter={me?.role === "CARE_WORKER"} /> },
            { key: "incidents", label: "사건", content: <IncidentTab recipientId={recipientId} /> },
            { key: "reports", label: "보고서", content: <ReportTab recipientId={recipientId} canList={me?.role === "SOCIAL_WORKER"} /> },
            { key: "devices", label: "기기", content: <DeviceTab recipientId={recipientId} /> },
          ]}
        />
      )}
    </AppFrame>
  );
}
