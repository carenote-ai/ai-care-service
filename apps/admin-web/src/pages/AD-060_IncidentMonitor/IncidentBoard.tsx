import { Badge, Button, Card, ChoiceChips, formatKstDateTime } from "@ai-care/ui";
import { EscalationPhase, IncidentStatus, IncidentType, type IncidentListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminIncidentFilter } from "../../api/incidents.js";
import { actionText, PHASE_LABEL, STATUS_LABEL, statusText, TRIGGER_LABEL, TYPE_LABEL } from "../../features/incidents/labels.js";
import { PagedTable } from "../../features/incidents/PagedTable.js";
import { usePagedList } from "../../features/incidents/usePagedList.js";
import { useServices } from "../../session/SessionProvider.js";
import { IncidentTimeline } from "./IncidentTimeline.js";
import { SCENARIO_LABEL } from "./mockFallSecurity.js";

const ALL = "ALL";
type OrAll<T extends string> = T | typeof ALL;

const withAll = <T extends string>(labels: Record<T, string>, values: readonly T[]) => [{ value: ALL as OrAll<T>, label: "전체" }, ...values.map((value) => ({ value: value as OrAll<T>, label: labels[value] }))];

const STATUS_OPTIONS = withAll(STATUS_LABEL, IncidentStatus.options);
const TYPE_OPTIONS = withAll(TYPE_LABEL, IncidentType.options);
const PHASE_OPTIONS = withAll(PHASE_LABEL, EscalationPhase.options);
const TEST_OPTIONS = [
  { value: "INCLUDE" as const, label: "포함" },
  { value: "EXCLUDE" as const, label: "제외" },
];

const COLUMNS = ["감지 시각", "사건", "대상자", "종류", "상태", "단계·다음 동작", "조치", "타임라인"] as const;

const OPEN_STATUSES: readonly IncidentStatus[] = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"];

/** 타임라인 창이 열 사건. 표의 줄에서 열면 사건 번호를 알고, 주소(`?incidentId=`)로 열면 ID만 압니다. */
const INCIDENT_PARAM = "incidentId";

/**
 * 전체 사건 표와 필터(상태·종류·테스트·다음 동작), 줄에서 여는 체인 타임라인.
 * - 대상자 성명은 가리지 않고 보입니다. 상세 주소·전화번호는 이 화면에 없습니다(서버가 주지 않음. `AD-061`에서만 봄).
 * - 조회만 합니다. 조치·종결 버튼을 두지 않습니다(01장 7 S17).
 * - 타임라인은 `?incidentId=`로도 열립니다(모의 낙상 결과의 링크, 05장 9).
 * - 새 사건으로 이어져 끝난 사건은 상태 칸에 "새 사건으로 이어짐"을 보이고 조치 칸을 비웁니다(담당자 앱 사건 목록과 같은 글자, 이슈 1065).
 * - 모의 낙상으로 만든 사건은 서버가 `mockFall`을 줄 때만 "모의 낙상" 배지와 각본을 보입니다(05장 9, 06장 3-11). 값이 없으면 "테스트" 배지만 보입니다.
 */
export function IncidentBoard({ refreshSignal = 0 }: { /** 값이 바뀔 때마다 첫 쪽을 조용히 다시 받습니다(모의 낙상을 보낸 뒤, #1039). */ refreshSignal?: number } = {}) {
  const { api } = useServices();
  const [status, setStatus] = useState<OrAll<IncidentStatus>>(ALL);
  const [type, setType] = useState<OrAll<IncidentType>>(ALL);
  const [phase, setPhase] = useState<OrAll<EscalationPhase>>(ALL);
  const [test, setTest] = useState<"INCLUDE" | "EXCLUDE">("INCLUDE");
  const [params, setParams] = useSearchParams();
  const openId = params.get(INCIDENT_PARAM);

  const fetchPage = useCallback(
    (cursor: string | null) => {
      const filter: AdminIncidentFilter = {
        status: status === ALL ? undefined : status,
        type: type === ALL ? undefined : type,
        nextPhase: phase === ALL ? undefined : phase,
        includeTest: test === "INCLUDE",
      };
      return api.listAdminIncidents(filter, cursor);
    },
    [api, status, type, phase, test],
  );
  const { list, reload, loadMore, refreshQuietly } = usePagedList<IncidentListItem>(fetchPage);
  const seenSignal = useRef(refreshSignal);
  useEffect(() => {
    if (seenSignal.current === refreshSignal) return;
    seenSignal.current = refreshSignal;
    void refreshQuietly();
  }, [refreshSignal, refreshQuietly]);

  function openTimeline(incidentId: string | null) {
    const next = new URLSearchParams(params);
    if (incidentId) next.set(INCIDENT_PARAM, incidentId);
    else next.delete(INCIDENT_PARAM);
    setParams(next, { replace: true });
  }

  const opened = openId && list.kind === "ready" ? list.items.find((item) => item.id === openId) : undefined;

  return (
    <>
      <Card title="필터" titleAs="h2">
        <div className="flex flex-col gap-4">
          <ChoiceChips label="상태" options={STATUS_OPTIONS} value={status} onChange={setStatus} />
          <ChoiceChips label="종류" options={TYPE_OPTIONS} value={type} onChange={setType} />
          <ChoiceChips label="테스트 사건" options={TEST_OPTIONS} value={test} onChange={setTest} />
          <ChoiceChips label="다음 동작" options={PHASE_OPTIONS} value={phase} onChange={setPhase} />
        </div>
      </Card>
      <Card
        title="사건"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void reload()} disabled={list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        <PagedTable
          list={list}
          caption="사건 목록"
          columns={COLUMNS}
          emptyMessage="조건에 맞는 사건이 없습니다."
          errorMessage="사건 목록을 불러오지 못했습니다."
          onReload={() => void reload()}
          onMore={() => void loadMore()}
          renderRow={(item) => (
            <tr key={item.id} className="border-b border-divider">
              <td className="py-2 pr-4">{formatKstDateTime(item.detectedAt)}</td>
              <th scope="row" className="py-2 pr-4 font-bold">
                <span className="flex flex-wrap items-center gap-2">
                  {item.displayNo}
                  {item.isTest ? <Badge tone="gray">테스트</Badge> : null}
                  {item.mockFall ? (
                    <Badge tone="warning" appearance="outline">
                      모의 낙상 · {SCENARIO_LABEL[item.mockFall.scenario]}
                    </Badge>
                  ) : null}
                </span>
              </th>
              <td className="py-2 pr-4">{item.recipient.name}</td>
              <td className="py-2 pr-4">{TYPE_LABEL[item.type]}</td>
              <td className="py-2 pr-4">
                <span className="flex flex-wrap items-center gap-2">
                  <Badge tone={OPEN_STATUSES.includes(item.status) ? "danger" : "gray"}>{statusText(item)}</Badge>
                  {item.emergencyCall ? (
                    <Badge tone={item.emergencyCall.isAccepted ? "warning" : "danger"} appearance="outline">
                      119 {TRIGGER_LABEL[item.emergencyCall.trigger]}
                      {item.emergencyCall.isAccepted ? "" : " (접수 전)"}
                    </Badge>
                  ) : null}
                </span>
              </td>
              <td className="py-2 pr-4">
                {item.chain.step ? `${item.chain.step}차` : "-"}
                {OPEN_STATUSES.includes(item.status) && item.chain.timer ? ` · ${PHASE_LABEL[item.chain.timer]}` : ""}
                {OPEN_STATUSES.includes(item.status) && item.chain.timer && item.chain.dueAt ? ` (마감 ${formatKstDateTime(item.chain.dueAt)})` : ""}
              </td>
              <td className="py-2 pr-4">{actionText(item)}</td>
              <td className="py-2">
                <Button variant="secondary" size="small" onClick={() => openTimeline(item.id)} aria-label={`${item.displayNo} 타임라인`}>
                  타임라인
                </Button>
              </td>
            </tr>
          )}
        />
      </Card>
      <IncidentTimeline incidentId={openId} displayNo={opened?.displayNo ?? null} onClose={() => openTimeline(null)} />
    </>
  );
}
