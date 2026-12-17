import { Badge, Button, Card, ForbiddenNotice, ListState } from "@ai-care/ui";
import type { AgencyListItem, RecipientAssignment } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { generatePath, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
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

/** 탭 5개(명세 05장 9). #91이 기본 정보·배정을, #94가 기기를, #119가 보호자를, #169가 대상자 폰을 만들었습니다. 아직 비어 있는 탭은 `ownerIssue` 번호의 이슈가 채웁니다. */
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
  | { kind: "error"; message: string }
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
      else if (error instanceof ApiError && error.status === 404) setLoad({ kind: "error", message: "없는 대상자입니다." });
      else setLoad({ kind: "error", message: "대상자 정보를 불러오지 못했습니다." });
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
      <>
        <h1 className="text-big font-bold text-fg-strong">대상자 상세</h1>
        {load.kind === "loading" ? <ListState state="loading" /> : null}
        {load.kind === "error" ? <ListState state="error" errorMessage={load.message} onRetry={() => void loadAll()} /> : null}
        {load.kind === "forbidden" ? <ForbiddenNotice onHome={() => navigate(ROUTES.recipients)}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
      </>
    );
  }

  const { recipient, assignments } = load;
  const status = RECIPIENT_STATUS[recipient.status];
  const current = TABS.find((t) => t.key === tab)!;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="text-big font-bold text-fg-strong">대상자 상세</h1>
          <p className="flex items-center gap-2 text-fg">
            <span className="font-bold">{recipient.name}</span>
            <span className="text-fg-subtle">{recipient.recipientCode}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="medium" onClick={() => navigate(ROUTES.recipients)}>
            목록으로
          </Button>
          <Button size="medium" onClick={() => navigate(generatePath(ROUTES.recipientEdit, { recipientId: recipient.id }))}>
            수정
          </Button>
        </div>
      </div>

      <div role="tablist" aria-label="대상자 상세 탭" className="flex flex-wrap gap-2 border-b border-border pb-2">
        {TABS.map((t) => (
          <Button
            key={t.key}
            role="tab"
            id={`tab-${t.key}`}
            aria-selected={t.key === tab}
            aria-controls={`tabpanel-${t.key}`}
            variant={t.key === tab ? "primary" : "tertiary"}
            size="medium"
            onClick={() => selectTab(t.key)}
          >
            {t.label}
          </Button>
        ))}
      </div>

      <div role="tabpanel" id={`tabpanel-${current.key}`} aria-labelledby={`tab-${current.key}`} className="flex flex-col gap-6">
        {tab === "basic" ? (
          <BasicInfoTab
            recipient={recipient}
            assignments={assignments}
            agencyName={agencies.find((a) => a.id === recipient.agencyId)?.name ?? null}
            onChanged={(next) => setLoad({ ...load, recipient: next })}
            onShowAssignments={() => selectTab("assignments")}
          />
        ) : null}
        {tab === "assignments" ? (
          <AssignmentTab recipient={recipient} assignments={assignments} onSaved={(next) => setLoad({ ...load, assignments: next })} />
        ) : null}
        {tab === "guardians" ? <GuardiansTab recipient={recipient} onChanged={(next) => setLoad({ ...load, recipient: next })} /> : null}
        {tab === "devices" ? <DevicesTab recipientId={recipient.id} onAddDevice={() => navigate(generatePath(ROUTES.deviceRegistration, { recipientId: recipient.id }))} /> : null}
        {tab === "recipient-phone" ? <RecipientPhoneTab recipientId={recipient.id} /> : null}
        {"ownerIssue" in current ? (
          <Card title={current.label} titleAs="h2">
            <ListState state="empty" emptyMessage={`${current.label} 탭은 아직 준비 중입니다.`} />
          </Card>
        ) : null}
      </div>

      {registeringDevice ? <DeviceRegistrationQrDialog recipientId={recipient.id} onClose={() => navigate(`${detailPath}?tab=devices`, { replace: true })} /> : null}
    </>
  );
}
