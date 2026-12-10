import { Alert, Badge, Button, Card } from "@ai-care/ui";
import type { FailedNotificationListItem } from "@ai-care/contracts";
import { useCallback } from "react";
import { DLQ_RESULT_LABEL, formatKstSeconds, ROLE_LABEL } from "../../features/incidents/labels.js";
import { PagedTable } from "../../features/incidents/PagedTable.js";
import { usePagedList } from "../../features/incidents/usePagedList.js";
import { useServices } from "../../session/SessionProvider.js";

const COLUMNS = ["시각", "사건", "단계", "수신자", "실패 사유", "재시도 횟수", "DLQ 처리 결과"] as const;

/**
 * `AD-062` 발송 실패 이력 (명세 05장 9, 02 F-ADM-02 3번, 03 F-ESC-04, 이슈 #137).
 * 실패 알림 표(시각, 사건, 단계, 수신자, 실패 사유, 재시도 횟수, DLQ 처리 결과)를 읽기만 합니다. 다시 보내기 같은 동작은 없습니다.
 * 수신자는 이름과 역할만 보입니다(전화번호는 `AD-021`에서만 봄). 알림 문구는 서버가 주지 않습니다.
 * 실패 상태와 DLQ 처리 결과(`notifications.dlq_result`)는 발송 실패 처리(#106)와 DLQ 처리기가 채웁니다. 아직 채워지지 않은 칸은 "-"입니다.
 */
export function DeliveryFailures() {
  const { api } = useServices();
  const fetchPage = useCallback((cursor: string | null) => api.listFailedNotifications(cursor), [api]);
  const { list, reload, loadMore } = usePagedList<FailedNotificationListItem>(fetchPage);

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">발송 실패 이력</h1>
      <Alert tone="info">푸시 발송이 끝내 실패한 알림만 보입니다. 다시 시도해 성공한 알림은 여기에 나오지 않습니다.</Alert>
      <Card
        title="실패 알림"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void reload()} disabled={list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        <PagedTable
          list={list}
          caption="발송 실패 알림"
          columns={COLUMNS}
          emptyMessage="발송에 실패한 알림이 없습니다."
          errorMessage="발송 실패 이력을 불러오지 못했습니다."
          onReload={() => void reload()}
          onMore={() => void loadMore()}
          renderRow={(item) => (
            <tr key={item.id} className="border-b border-divider">
              <td className="py-2 pr-4">{formatKstSeconds(item.failedAt)}</td>
              <th scope="row" className="py-2 pr-4 font-bold">
                {item.incident ? (
                  <span className="flex flex-wrap items-center gap-2">
                    {item.incident.displayNo}
                    {item.incident.isTest ? <Badge tone="gray">테스트</Badge> : null}
                  </span>
                ) : (
                  <span className="font-normal">사건 알림 아님</span>
                )}
              </th>
              <td className="py-2 pr-4">{item.step ? `${item.step}차` : "-"}</td>
              <td className="py-2 pr-4">{item.receiver ? `${item.receiver.name} (${ROLE_LABEL[item.receiver.role]})` : "대상자 폰"}</td>
              <td className="py-2 pr-4">{item.failReason ?? "-"}</td>
              <td className="py-2 pr-4">{item.retryCount}회</td>
              <td className="py-2">{item.dlqResult ? DLQ_RESULT_LABEL[item.dlqResult] : "-"}</td>
            </tr>
          )}
        />
      </Card>
    </>
  );
}
