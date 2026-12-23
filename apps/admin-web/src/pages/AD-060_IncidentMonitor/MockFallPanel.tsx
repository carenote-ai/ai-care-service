import { Alert, Button, Card, ChoiceChips, ConfirmDialog, ListState } from "@ai-care/ui";
import { MockFallInProgressDetails, MockFallScenario, type MockFallResponse, type MockFallTargetDevice } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/index.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";
import { DEFAULT_SCENARIO, MOCK_FALL_CONFIRM, MOCK_FALL_GUIDANCE, SCENARIO_LABEL } from "./mockFallSecurity.js";

// `AD-060` 사건 모니터 위쪽의 "모의 낙상" 구역 (명세 02 F-ADM-05, 05장 9·11, 흐름 24, 이슈 #415).
// 스위치(`MOCK_FALL_ENABLED`)가 켜진 환경에서만 보입니다. 꺼져 있거나 목록을 불러오지 못하면 구역 자체를 그리지 않습니다(사건 표에 방해가 되지 않게).
// 만든 사건의 타임라인은 사건 모니터가 `?incidentId=`로 엽니다(표와 타임라인은 #137).

type Load = { kind: "loading" } | { kind: "hidden" } | { kind: "ready"; devices: MockFallTargetDevice[] };
type Outcome = { kind: "sent"; incident: MockFallResponse } | { kind: "error"; message: string; incidentId: string | null } | null;

/** 만든 사건(또는 끝나지 않은 사건)의 타임라인 주소 */
export const incidentTimelinePath = (incidentId: string) => `${ROUTES.incidents}?incidentId=${encodeURIComponent(incidentId)}`;

const deviceName = (d: MockFallTargetDevice) => `${d.label} · ${d.recipientCode}`;

/** 오류 코드에 맞는 문구 (05장 9). 끝나지 않은 사건이면 그 사건 ID도 돌려줍니다. */
function errorOutcome(error: unknown): Exclude<Outcome, null | { kind: "sent" }> {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "MOCK_FALL_DISABLED":
        return { kind: "error", message: "이 환경에서는 모의 낙상이 꺼져 있습니다.", incidentId: null };
      case "MOCK_FALL_DEVICE_NOT_ALLOWED":
        return { kind: "error", message: "이 기기로는 모의 낙상을 보낼 수 없습니다. 기기 목록을 새로 불러왔습니다.", incidentId: null };
      case "MOCK_FALL_INCIDENT_IN_PROGRESS": {
        const details = MockFallInProgressDetails.safeParse(error.details);
        return { kind: "error", message: "끝나지 않은 사건이 있어 보낼 수 없습니다. 앞 사건을 담당자 앱에서 조치로 끝내 주세요.", incidentId: details.success ? details.data.incidentId : null };
      }
      default:
        return { kind: "error", message: error.message, incidentId: null };
    }
  }
  return { kind: "error", message: "모의 낙상을 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.", incidentId: null };
}

export function MockFallPanel({ onSent }: { onSent?: () => void } = {}) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [scenario, setScenario] = useState<MockFallScenario>(DEFAULT_SCENARIO);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const refresh = useCallback(async () => {
    try {
      const targets = await api.getMockFallTargets();
      if (!targets.enabled) {
        setLoad({ kind: "hidden" });
        return;
      }
      setLoad({ kind: "ready", devices: targets.devices });
      // 고른 기기가 더는 고를 수 없으면(끝나지 않은 사건이 생김 등) 고르기를 풉니다.
      setDeviceId((current) => (targets.devices.some((d) => d.deviceId === current && d.activeIncidentId === null) ? current : null));
    } catch {
      setLoad({ kind: "hidden" });
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (load.kind !== "ready") return null;

  const selectable = load.devices.filter((d) => d.activeIncidentId === null);
  const busy = load.devices.filter((d) => d.activeIncidentId !== null);
  const chosen = selectable.find((d) => d.deviceId === deviceId) ?? null;

  async function send() {
    if (!chosen) return;
    setSending(true);
    try {
      const incident = await api.sendMockFall({ deviceId: chosen.deviceId, scenario });
      setOutcome({ kind: "sent", incident });
      onSent?.();
    } catch (error) {
      setOutcome(errorOutcome(error));
    } finally {
      setSending(false);
      setConfirming(false);
      await refresh();
    }
  }

  return (
    <Card title="모의 낙상" titleAs="h2">
      <div className="cn-admin-stack">
        {load.devices.length === 0 ? <ListState state="empty" emptyMessage="모의 낙상을 보낼 수 있는 시뮬레이터 기기가 없습니다." /> : null}
        {selectable.length > 0 ? (
          <ChoiceChips
            label="기기"
            options={selectable.map((d) => ({ value: d.deviceId, label: deviceName(d) }))}
            value={chosen?.deviceId ?? null}
            onChange={(value) => {
              setDeviceId(value);
              setOutcome(null);
            }}
            disabled={sending}
          />
        ) : null}
        {busy.length > 0 ? (
          <ul className="flex flex-col gap-1 text-meta text-fg-subtle" aria-label="고를 수 없는 기기">
            {busy.map((d) => (
              <li key={d.deviceId}>
                {deviceName(d)}: 끝나지 않은 사건이 있어 고를 수 없습니다.{" "}
                <Link className="cn-admin-link" to={incidentTimelinePath(d.activeIncidentId as string)}>
                  그 사건 보기
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
        <ChoiceChips
          label="각본"
          options={MockFallScenario.options.map((value) => ({ value, label: SCENARIO_LABEL[value] }))}
          value={scenario}
          onChange={(value) => setScenario(value)}
          disabled={sending}
        />
        <Alert tone="warning">{MOCK_FALL_GUIDANCE}</Alert>
        <div className="cn-admin-actions">
          <Button variant="secondary" size="medium" className="cn-act-danger" onClick={() => setConfirming(true)} disabled={!chosen || sending}>
            모의 낙상 보내기
          </Button>
        </div>
        {outcome?.kind === "sent" ? (
          <Alert tone="success" title="모의 낙상을 보냈습니다.">
            사건 번호 {outcome.incident.displayNo}.{" "}
            <Link className="cn-admin-link" to={incidentTimelinePath(outcome.incident.incidentId)}>
              사건 타임라인 열기
            </Link>
          </Alert>
        ) : null}
        {outcome?.kind === "error" ? (
          <Alert tone="danger">
            {outcome.message}
            {outcome.incidentId ? (
              <>
                {" "}
                <Link className="cn-admin-link" to={incidentTimelinePath(outcome.incidentId)}>
                  그 사건 보기
                </Link>
              </>
            ) : null}
          </Alert>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirming && chosen !== null}
        title={MOCK_FALL_CONFIRM.title}
        confirmLabel={MOCK_FALL_CONFIRM.confirmLabel}
        tone="danger"
        busy={sending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void send()}
      >
        <p>기기: {chosen ? deviceName(chosen) : "-"}</p>
        <p>각본: {SCENARIO_LABEL[scenario]}</p>
        <p className="cn-admin-name">{MOCK_FALL_CONFIRM.question}</p>
      </ConfirmDialog>
    </Card>
  );
}
