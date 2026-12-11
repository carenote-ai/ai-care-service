import { Badge, formatKstDateTime, Icon } from "@ai-care/ui";
import { Link } from "react-router-dom";
import type { IncidentListItem } from "../../api/index.js";
import { TYPE_LABEL } from "../../features/incident/view.js";
import { actionText, cameraText, emergencyCallBadge, outcomeText, statusText } from "../../features/incidentList/view.js";
import { ROUTES } from "../../routes.js";

export type RowKind = "ACTIVE" | "RESPONDING" | "PAST";

export interface IncidentRowProps {
  item: IncidentListItem;
  kind: RowKind;
}

/**
 * 사건 목록의 한 줄(명세 05장 ST-030): 종류 배지, 대상자 성명, 감지 시각, 카메라 위치, 상태, 조치, 결과 분류, "테스트" 배지.
 * 119 접수 기록이 있으면 상태와 상관없이 119 배지("119 신고됨" 또는 "119 접수 확인 필요")를 둡니다(#374, 부록 B 278번).
 * 진행 중·대응 중·지난 사건 모두 `/incidents/:id`로 가고, `ST-020`과 `ST-031` 가운데 어느 화면이 열리는지는 서버의 `view`가 정합니다.
 * 목록 응답에는 상세 주소와 전화번호가 없으므로 이 줄도 보이지 않습니다.
 */
export function IncidentRow({ item, kind }: IncidentRowProps) {
  const outcome = outcomeText(item);
  const call119 = emergencyCallBadge(item);
  return (
    <li className="border-b border-divider last:border-b-0">
      <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.incident(item.id)}>
        <span className="flex items-center justify-between gap-3">
          <strong>{item.recipient.name}</strong>
          <Icon name="angle" className="-rotate-90 text-fg-subtle" />
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone="gray">{TYPE_LABEL[item.type]}</Badge>
          {kind === "ACTIVE" ? (
            <Badge tone="danger">
              진행 중
            </Badge>
          ) : null}
          {call119 ? <Badge tone="danger">{call119}</Badge> : null}
          {item.status === "RECOVERY_PENDING" ? <Badge tone="warning">확인 필요</Badge> : null}
          {kind === "RESPONDING" ? <Badge tone="information">대응 중</Badge> : null}
          {item.isTest ? <Badge tone="gray">테스트</Badge> : null}
        </span>
        <span className="text-meta text-fg-subtle">
          {formatKstDateTime(item.detectedAt)} · {cameraText(item)}
        </span>
        <span className="text-meta text-fg-subtle">
          {statusText(item)} · {actionText(item)}
          {outcome ? ` · 결과 ${outcome}` : ""}
        </span>
      </Link>
    </li>
  );
}
