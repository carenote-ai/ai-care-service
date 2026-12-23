import { Badge, Button, Card, ListState, Tabs } from "@ai-care/ui";
import type { AgencyListItem, RecipientAssignment } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { generatePath, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import { Forbidden } from "../../components/Forbidden.js";
import { RECIPIENT_STATUS } from "../../features/recipients/labels.js";
import { summaryOf, type RecipientSummary } from "../../features/recipients/summary.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import { AssignmentTab } from "./AssignmentTab.js";
import { DeviceRegistrationQrDialog } from "../AD-043_DeviceRegistrationQr/DeviceRegistrationQrDialog.js";
import { BasicInfoTab } from "./BasicInfoTab.js";
import { DevicesTab } from "./DevicesTab.js";
import { GuardiansTab } from "./GuardiansTab.js";
import { RecipientPhoneTab } from "./RecipientPhoneTab.js";

/** 탭 5개(명세 05장 9). #91이 기본 정보·배정을, #94가 기기를, #119가 보호자를, #169가 대상자 폰을 만들었습니다. */
const TABS = [
  { key: "basic", label: "기본 정보" },
  { key: "assignments", label: "배정" },
  { key: "guardians", label: "보호자" },
  { key: "devices", label: "기기" },
  { key: "recipient-phone", label: "대상자 폰" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

function tabOf(value: string | null): TabKey {
  return TABS.find((t) => t.key === value)?.key ?? "basic";
}

type Load =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "missing" }
  | { kind: "forbidden" }
  | { kind: "ready"; recipient: RecipientSummary; assignments: RecipientAssignment[] };

export interface RecipientDetailProps {
  /** `AD-043` 기기 등록 QR 창의 주소로 열렸을 때. 기기 탭을 보이고 그 위에 창을 띄웁니다(#94). */
  registeringDevice?: boolean;
}

/**
 * `AD-042` 대상자 상세(명세 05장 9, 02 F-RCP-02·03, 이슈 #91 할 일 2~4).
 * 탭은 주소의 `?tab=`으로 고릅니다(새로 고침·뒤로 가기에도 그 탭). 상세 주소·전화번호·비상연락망·건강정보는 이 화면에 보이지 않습니다
 * (명세 01장 3. 관리자는 대상자 등록·수정 `AD-041`에서만 봄).
 */
export function RecipientDetail({ registeringDevice = false }: RecipientDetailProps = {}) {
  const { recipientId = "" } = useParams();
  const { api } = useServices();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = registeringDevice ? "devices" : tabOf(params.get("tab"));
  const detailPath = generatePath(ROUTES.recipientDetail, { recipientId });
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [agencies, setAgencies] = useState<AgencyListItem[]>([]);

  const loadAll = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      const [recipient, assignments] = await Promise.all([api.getRecipient(recipientId), api.listRecipientAssignments(recipientId)]);
      // 상세 주소·전화번호 등은 상태에 두지 않습니다(`features/recipients/summary.ts`).
      setLoad({ kind: "ready", recipient: summaryOf(recipient), assignments });
    } catch (error) {
      if (isForbidden(error)) setLoad({ kind: "forbidden" });
      else if (error instanceof ApiError && error.status === 404) setLoad({ kind: "missing" });
      else setLoad({ kind: "error" });
    }
  }, [api, recipientId]);

  useEffect(() => {
    void loadAll();
    api.listRecipientAgencies().then(setAgencies, () => setAgencies([]));
  }, [api, loadAll]);

  function selectTab(key: TabKey) {
    // 기기 등록 QR 주소에서 탭을 누르면 대상자 상세 주소로 돌아갑니다.
    if (registeringDevice) navigate(key === "basic" ? detailPath : `${detailPath}?tab=${key}`, { replace: true });
    else setParams(key === "basic" ? {} : { tab: key }, { replace: true });
  }

  if (load.kind !== "ready") {
    return (
      <div className="cn-admin-page">
        <div className="cn-admin-head">
          <h1>대상자 상세</h1>
        </div>
        {load.kind === "loading" ? (
          <Card>
            <ListState state="loading" />
          </Card>
        ) : null}
        {load.kind === "error" ? (
          <Card>
            <ListState state="error" errorMessage="대상자 정보를 불러오지 못했습니다." onRetry={() => void loadAll()} />
          </Card>
        ) : null}
        {/* 없는 대상자는 다시 시도해도 같아서 목록으로 보냅니다. */}
        {load.kind === "missing" ? (
          <Card>
            <ListState
              state="empty"
              emptyMessage="없는 대상자입니다."
              emptyAction={
                <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => navigate(ROUTES.recipients)}>
                  목록으로
                </Button>
              }
            />
          </Card>
        ) : null}
        {load.kind === "forbidden" ? <Forbidden onHome={() => navigate(ROUTES.recipients)} /> : null}
      </div>
    );
  }

  const { recipient, assignments } = load;
  const status = RECIPIENT_STATUS[recipient.status];

  /** 고른 탭의 내용. 고르지 않은 탭은 그리지 않습니다. */
  const content = {
    basic: () => (
      <BasicInfoTab
        recipient={recipient}
        assignments={assignments}
        agencyName={agencies.find((a) => a.id === recipient.agencyId)?.name ?? null}
        onChanged={(next) => setLoad({ ...load, recipient: next })}
        onShowAssignments={() => selectTab("assignments")}
      />
    ),
    assignments: () => <AssignmentTab recipient={recipient} assignments={assignments} onSaved={(next) => setLoad({ ...load, assignments: next })} />,
    guardians: () => <GuardiansTab recipient={recipient} onChanged={(next) => setLoad({ ...load, recipient: next })} />,
    devices: () => <DevicesTab recipientId={recipient.id} onAddDevice={() => navigate(generatePath(ROUTES.deviceRegistration, { recipientId: recipient.id }))} />,
    "recipient-phone": () => <RecipientPhoneTab recipientId={recipient.id} />,
  }[tab]();

  return (
    <div className="cn-admin-page">
      <div className="cn-admin-head">
        <div className="cn-admin-title">
          <h1>대상자 상세</h1>
          <p>
            <b>{recipient.name}</b>
            <span>{recipient.recipientCode}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => navigate(ROUTES.recipients)}>
            목록으로
          </Button>
          <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => navigate(generatePath(ROUTES.recipientEdit, { recipientId: recipient.id }))}>
            수정
          </Button>
        </div>
      </div>

      <Tabs label="대상자 상세 탭" current={tab} onSelect={selectTab} scrollable items={TABS.map(({ key, label }) => ({ key, label, content: key === tab ? content : null }))} />

      {registeringDevice ? <DeviceRegistrationQrDialog recipientId={recipient.id} onClose={() => navigate(`${detailPath}?tab=devices`, { replace: true })} /> : null}
    </div>
  );
}
