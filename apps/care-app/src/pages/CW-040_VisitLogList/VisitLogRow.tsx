import type { VisitLogListItem } from "@ai-care/contracts";
import { Badge, ListRow } from "@ai-care/ui";
import { Link } from "react-router-dom";
import { dayText, documentStateText, sourceText, statusText, summaryText, typeText } from "../../features/visitLogList/view.js";
import { ROUTES } from "../../routes.js";

export interface VisitLogRowProps {
  item: VisitLogListItem;
}

/**
 * 안부확인 목록의 한 줄(명세 05장 CW-040): 일자, 대상자, 방문·전화, 건강·식사·복약·정서 요약, 입력 경로, 상태.
 * 기록 줄은 `ST-050`(읽기 전용)으로 갑니다. 확인 전 기록을 `CW-031`로 보내는 일은 #157이 더합니다(이슈 #139).
 * 문서 줄(읽는 중·추출 실패)은 갈 곳이 아직 없어 누르지 않습니다. 서버가 목록에 넣는 일은 #152가 했고, 이동은 문서 결과 화면을 다루는 #157 몫입니다.
 */
export function VisitLogRow({ item }: VisitLogRowProps) {
  if (item.kind === "DOCUMENT") {
    return (
      <ListRow
        as="div"
        name={
          <>
            <span>{item.recipient.name}</span> 님
          </>
        }
        chips={<Badge tone="gray">PDF</Badge>}
        result={documentStateText(item)}
        meta={item.status === "FAILED" ? (item.failReason ?? "글자를 읽지 못했습니다.") : "문서를 읽고 있습니다."}
      />
    );
  }
  const type = typeText(item);
  return (
    <ListRow
      as={Link}
      to={ROUTES.visitLog(item.visitLogId)}
      name={
        <>
          <span>{item.recipient.name}</span> 님
        </>
      }
      chips={
        <>
          {type ? <Badge tone="gray">{type}</Badge> : null}
          <Badge tone="gray">{sourceText(item)}</Badge>
        </>
      }
      result={statusText(item)}
      meta={
        <>
          {dayText(item.visitDate)}
          {item.startTime ? ` ${item.startTime}` : ""}
          {summaryText(item) ? (
            <>
              <br />
              {summaryText(item)}
            </>
          ) : null}
        </>
      }
    />
  );
}
