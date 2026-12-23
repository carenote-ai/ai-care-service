import { Alert, Badge, Button, Card, formatKstDateTime, InfoRows, ListState, Modal } from "@ai-care/ui";
import type { EmergencyCallDetail, EmergencyCallListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ApiError, isForbidden } from "../../api/index.js";
import { CALL_RESULT_LABEL, formatKstSeconds, TRIGGER_LABEL, TYPE_LABEL } from "../../features/incidents/labels.js";
import { PagedTable } from "../../features/incidents/PagedTable.js";
import { usePagedList } from "../../features/incidents/usePagedList.js";
import { useServices } from "../../session/SessionProvider.js";

const COLUMNS = ["접수 시각", "사건", "사유", "접수 결과", "정상 회복 알림", "신고 내용"] as const;

/**
 * 새 접수를 확인하는 간격(밀리초). 명세가 "접수가 새로 생기면 맨 위에 강조"(05장 9 `[제안]`)만 정하고 간격을 정하지 않아 화면 상수로 둡니다(PR 본문).
 * 서버 설정(`config/detection.yaml`)의 값이 아니고 체인 동작과 관계없습니다.
 */
export const MOCK119_REFRESH_MS = 10_000;

const RESULT_TONE = { ACCEPTED: "success", PENDING: "warning", FAILED: "danger" } as const;

type ReportLoad = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; call: EmergencyCallDetail };

/**
 * `AD-061` 모의 119 접수 (명세 05장 9, 03 F-ESC-07, 02 F-ADM-02, 이슈 #137). 시연에서 "119로 신고가 나갔다"를 보여 주는 화면입니다.
 * - 표: 접수 시각, 사건, 사유, 접수 결과, 정상 회복 알림. 우리 DB의 접수 기록을 읽습니다(Discord를 읽지 않음).
 * - 신고 내용(이름, 주소, 나이·성별, 감지 시각, 상황)은 줄의 "신고 내용"을 눌렀을 때만 받아 창에 보입니다. 서버가 조회마다 감사 로그를 남깁니다.
 *   관리자 화면 가운데 상세 주소가 보이는 곳은 이 창과 대상자 등록·수정뿐입니다. 창을 닫으면 받은 내용을 버립니다.
 * - 새 접수는 `MOCK119_REFRESH_MS`마다 확인해 맨 위에 "새 접수" 배지로 강조합니다.
 * - `?incidentId=`(Discord 메시지의 링크)로 열면 그 사건의 접수만 보입니다.
 */
export function Mock119() {
  const { api } = useServices();
  const [params, setParams] = useSearchParams();
  const incidentId = params.get("incidentId");
  const fetchPage = useCallback((cursor: string | null) => api.listEmergencyCalls({ incidentId, cursor }), [api, incidentId]);
  const { list, reload, loadMore, refreshQuietly } = usePagedList<EmergencyCallListItem>(fetchPage);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [opened, setOpened] = useState<EmergencyCallListItem | null>(null);
  const [report, setReport] = useState<ReportLoad>({ kind: "loading" });

  useEffect(() => {
    const timer = setInterval(() => {
      void refreshQuietly().then((added) => {
        if (added.length > 0) setFresh((before) => new Set([...before, ...added]));
      });
    }, MOCK119_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refreshQuietly]);

  // 신고 내용은 창을 열 때마다 새로 받습니다(조회마다 감사 로그). 닫으면 버립니다.
  useEffect(() => {
    if (!opened) return;
    let current = true;
    setReport({ kind: "loading" });
    api.getEmergencyCall(opened.id).then(
      (call) => {
        if (current) setReport({ kind: "ready", call });
      },
      (error: unknown) => {
        if (!current) return;
        const message =
          error instanceof ApiError && error.status === 404 ? "없는 접수 기록입니다." : isForbidden(error) ? "신고 내용을 볼 권한이 없습니다." : "신고 내용을 불러오지 못했습니다.";
        setReport({ kind: "error", message });
      },
    );
    return () => {
      current = false;
    };
  }, [api, opened]);

  function closeReport() {
    setOpened(null);
    setReport({ kind: "loading" });
  }

  return (
    <div className="cn-admin-page">
      <div className="cn-admin-head">
        <h1>모의 119 접수</h1>
        <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => void reload()} disabled={list.kind === "loading"}>
          새로 고침
        </Button>
      </div>
      {incidentId ? (
        <Alert tone="info" className="cn-admin-inline">
          <span className="flex flex-wrap items-center gap-2">
            한 사건의 접수만 보고 있습니다.
            <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => setParams({}, { replace: true })}>
              전체 보기
            </Button>
          </span>
        </Alert>
      ) : null}
      <Card>
        <PagedTable
          list={list}
          caption="모의 119 접수 내역"
          columns={COLUMNS}
          emptyMessage="모의 119 접수 내역이 없습니다."
          errorMessage="접수 내역을 불러오지 못했습니다."
          onReload={() => void reload()}
          onMore={() => void loadMore()}
          pinLast
          renderRow={(call) => (
            <tr key={call.id} className={fresh.has(call.id) ? "fresh" : undefined}>
              <td>
                <span className="flex flex-wrap items-center gap-2">
                  {formatKstSeconds(call.createdAt)}
                  {fresh.has(call.id) ? (
                    <Badge tone="danger" appearance="solid">
                      새 접수
                    </Badge>
                  ) : null}
                </span>
              </td>
              <th scope="row">
                <span className="flex flex-wrap items-center gap-2">
                  {call.incident.displayNo}
                  {call.incident.isTest ? <Badge tone="gray">테스트</Badge> : null}
                </span>
                <span className="block font-normal text-meta text-fg-subtle">
                  {call.recipient.name} · {TYPE_LABEL[call.incident.type]}
                </span>
              </th>
              <td>{TRIGGER_LABEL[call.trigger]}</td>
              <td>
                <Badge tone={RESULT_TONE[call.result]}>{CALL_RESULT_LABEL[call.result]}</Badge>
                <span className="block text-meta text-fg-subtle">
                  {[
                    call.result === "ACCEPTED" && call.acceptNo ? `접수 번호 ${call.acceptNo}` : null,
                    call.result === "FAILED" && call.failReason ? `사유 코드 ${call.failReason}` : null,
                    call.retryCount > 0 ? `재전송 ${call.retryCount}회` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </td>
              <td>
                {call.recoveryNotifiedAt ? (
                  <>
                    <Badge tone="information">정상 회복 알림</Badge>
                    <span className="block text-meta text-fg-subtle">{formatKstSeconds(call.recoveryNotifiedAt)}</span>
                  </>
                ) : (
                  <span className="text-fg-subtle">-</span>
                )}
              </td>
              <td className="act">
                <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => setOpened(call)} aria-label={`${call.incident.displayNo} 신고 내용`}>
                  신고 내용
                </Button>
              </td>
            </tr>
          )}
        />
      </Card>

      <Modal
        open={opened !== null}
        onClose={closeReport}
        title={opened ? `신고 내용 · ${opened.incident.displayNo}` : "신고 내용"}
        actions={
          <Button size="medium" onClick={closeReport}>
            닫기
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <Alert tone="info">신고 내용에는 상세 주소가 있습니다. 이 조회는 감사 로그에 남습니다.</Alert>
          {report.kind === "loading" ? <ListState state="loading" /> : null}
          {report.kind === "error" ? <Alert tone="danger">{report.message}</Alert> : null}
          {report.kind === "ready" && report.call.report === null ? <Alert tone="warning">저장된 신고 내용을 읽지 못했습니다. 접수 기록은 그대로 남아 있습니다.</Alert> : null}
          {report.kind === "ready" && report.call.report !== null ? (
            <InfoRows
              label="신고 내용"
              rows={[
                { label: "이름", value: report.call.report.name },
                {
                  label: "주소",
                  value: report.call.report.address.detail
                    ? `${report.call.report.address.region} ${report.call.report.address.detail}`
                    : `${report.call.report.address.region} (상세 주소 없이 신고됨)`,
                },
                { label: "나이·성별", value: `${report.call.report.age}세 · ${report.call.report.gender}` },
                { label: "감지 시각", value: formatKstDateTime(report.call.report.detectedAt) },
                { label: "상황", value: report.call.report.situation },
              ]}
            />
          ) : null}
        </div>
      </Modal>
    </div>
  );
}
