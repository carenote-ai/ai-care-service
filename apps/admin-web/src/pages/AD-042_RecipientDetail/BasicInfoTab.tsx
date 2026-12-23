import { Alert, Badge, Button, Card, ConfirmDialog, formatKstDate, InfoRows } from "@ai-care/ui";
import { RecipientActivationNotReadyDetails, type RecipientAssignment } from "@ai-care/contracts";
import { useState } from "react";
import { ApiError } from "../../api/index.js";
import { ACTIVATION_CONDITION_LABEL, missingActivationConditions } from "../../features/recipients/activation.js";
import { ACTIVATION_MISSING, CARE_GROUP, genderLabel, RECIPIENT_STATUS } from "../../features/recipients/labels.js";
import { summaryOf, type RecipientSummary } from "../../features/recipients/summary.js";
import { useServices } from "../../session/SessionProvider.js";

export interface BasicInfoTabProps {
  recipient: RecipientSummary;
  assignments: RecipientAssignment[];
  agencyName: string | null;
  onChanged: (next: RecipientSummary) => void;
  onShowAssignments: () => void;
}

const dateOrDash = (iso: string | null) => (iso ? formatKstDate(iso) : "없음");

/**
 * `AD-042` 기본 정보 탭: 요약과 상태 변경(이슈 #91 할 일 3·4).
 * 보이는 항목은 관리자가 대상자 상세에서 볼 수 있는 것만입니다(명세 01장 3). 전화번호·수급여부·비상연락망·생활환경·기저질환·상세 주소는 `AD-041`에서만 봅니다.
 * 잘못된 119 신고 경고(F-RCP-02 5번, F-INC-04 6번, #677): 서버가 준 `isFalseAutoCallWarning`이 참일 때만 보이고, 건수는 `falseAutoCallCount`입니다.
 * 기준 건수·기간은 서버 설정(`alert.false_call_alert_count`·`alert.false_call_window_day`)에만 있어 화면이 다시 계산하지 않습니다. 문구는 명세의 `[제안]`입니다.
 */
export function BasicInfoTab({ recipient, assignments, agencyName, onChanged, onShowAssignments }: BasicInfoTabProps) {
  const { api } = useServices();
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serverMissing, setServerMissing] = useState<string[] | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const missing = missingActivationConditions(recipient, assignments);
  const hasOnlineDevice = recipient.onlineDeviceCount > 0;

  async function changeStatus(status: "ACTIVE" | "INACTIVE") {
    setBusy(true);
    setError(null);
    setServerMissing(null);
    setDone(null);
    try {
      const next = await api.updateRecipient(recipient.id, { status });
      // PATCH 응답도 상세 주소 등을 실으므로 요약만 넘깁니다.
      onChanged(summaryOf(next));
      setDone(status === "ACTIVE" ? "운영 중으로 바꿨습니다." : "운영을 종료했습니다.");
    } catch (e) {
      if (e instanceof ApiError && e.code === "RECIPIENT_ACTIVATION_NOT_READY") {
        const details = RecipientActivationNotReadyDetails.safeParse(e.details);
        setServerMissing(details.success ? details.data.missing.map((m) => ACTIVATION_MISSING[m]) : []);
      }
      setError(e instanceof ApiError ? e.message : "상태를 바꾸지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setBusy(false);
      setConfirmingEnd(false);
    }
  }

  const status = RECIPIENT_STATUS[recipient.status];

  return (
    <>
      {recipient.isFalseAutoCallWarning ? (
        <Alert tone="warning" title={`잘못된 119 신고 ${recipient.falseAutoCallCount}건`}>
          <p>카메라 위치를 확인하세요.</p>
        </Alert>
      ) : null}
      {/* 성명·대상자 번호·상태는 화면 제목 줄에 있습니다. */}
      <Card title="기본 정보" titleAs="h2" className="cn-admin-info">
        <InfoRows
          label="대상자 기본 정보"
          rows={[
            { label: "생년월일", value: formatKstDate(`${recipient.birthDate}T00:00:00+09:00`) },
            { label: "성별", value: genderLabel(recipient.gender) },
            { label: "주소(읍·면·동)", value: recipient.addressRegion },
            { label: "소속 기관", value: agencyName ?? "-" },
            { label: "대상구분", value: CARE_GROUP[recipient.careGroup] },
            { label: "특화지원", value: recipient.isSpecializedSupport ? "예" : "아니오" },
            { label: "서비스 개시일", value: formatKstDate(`${recipient.serviceStartDate}T00:00:00+09:00`) },
            { label: "평소 취침 시간대", value: `${recipient.sleepStart} ~ ${recipient.sleepEnd}` },
            { label: "수집 동의일", value: dateOrDash(recipient.collectionConsentedAt) },
            { label: "건강정보 처리 동의일", value: dateOrDash(recipient.healthConsentedAt) },
            { label: "실시간 영상 열람 동의", value: recipient.liveVideoConsentedAt ? `예 (${formatKstDate(recipient.liveVideoConsentedAt)})` : "아니오" },
            { label: "보호자 공유 알림", value: recipient.isGuardianAlertEnabled ? "켜짐" : "꺼짐" },
            { label: "켜져 있는 감지 폰", value: `${recipient.onlineDeviceCount}대` },
          ]}
        />
      </Card>

      <Card
        title="운영 상태"
        titleAs="h2"
        aside={
          <span className="flex gap-2">
            {recipient.status !== "INACTIVE" ? (
              <Button variant="secondary" size="small" className="cn-act-danger" disabled={busy} onClick={() => setConfirmingEnd(true)}>
                운영 종료
              </Button>
            ) : null}
            {recipient.status !== "ACTIVE" ? (
              <Button size="small" disabled={missing.length > 0 || busy} onClick={() => void changeStatus("ACTIVE")}>
                운영 중으로 바꾸기
              </Button>
            ) : null}
          </span>
        }
      >
        <p className="flex items-center gap-2">
          <span>지금 상태</span>
          <Badge tone={status.tone}>{status.label}</Badge>
        </p>
        {done ? <Alert tone="success">{done}</Alert> : null}
        {error ? (
          <Alert tone="danger" title="상태를 바꾸지 못했습니다">
            <p>{error}</p>
            {serverMissing && serverMissing.length > 0 ? (
              <ul aria-label="서버가 알려 준 빠진 조건" className="list-disc pl-6">
                {serverMissing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            ) : null}
          </Alert>
        ) : null}

        {recipient.status !== "ACTIVE" && missing.length > 0 ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-meta text-fg-subtle">아래를 채우면 운영 중으로 바꿀 수 있습니다.</p>
            <ul aria-label="빠진 조건" className="list-disc pl-6">
              {missing.map((m) => (
                <li key={m}>{ACTIVATION_CONDITION_LABEL[m]}</li>
              ))}
            </ul>
            {missing.some((m) => m === "PRIORITY_ASSIGNED" || m === "PRIORITY_REACHABLE" || m === "SOCIAL_WORKER") ? (
              <Button variant="secondary" size="small" className="cn-act-gray" onClick={onShowAssignments}>
                배정 탭으로
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      {/* 운영 종료는 감지 폰이 꺼져 있어도 확인 창을 거칩니다(05장 11). 켜져 있으면 경고 문구를 보입니다(02 F-RCP-02 3번, 회의1202 35번). */}
      <ConfirmDialog
        open={confirmingEnd}
        title={hasOnlineDevice ? "감지 폰이 켜져 있습니다" : "운영을 종료할까요?"}
        confirmLabel="운영 종료"
        tone="danger"
        busy={busy}
        onConfirm={() => void changeStatus("INACTIVE")}
        onCancel={() => setConfirmingEnd(false)}
      >
        <div className="flex flex-col gap-2">
          {hasOnlineDevice ? (
            <p className="font-bold text-fg-strong">감지 폰이 켜져 있습니다. 바꾸면 이 대상자의 낙상 기록을 받지 않습니다.</p>
          ) : null}
          <p>
            대상: {recipient.name} ({recipient.recipientCode}), 켜져 있는 감지 폰 {recipient.onlineDeviceCount}대
          </p>
          <p>결과: 상태가 &quot;중지&quot;로 바뀌고, 이 대상자의 감지 기록·사건·일일 리포트를 만들지 않습니다. 진행 중인 사건이 있으면 바꿀 수 없습니다.</p>
        </div>
      </ConfirmDialog>
    </>
  );
}
