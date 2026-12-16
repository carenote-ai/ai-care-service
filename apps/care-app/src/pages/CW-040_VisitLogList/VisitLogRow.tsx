import type { VisitLogListItem } from "@ai-care/contracts";
import { Badge, ListRow } from "@ai-care/ui";
import { Fragment } from "react";
import { Link } from "react-router-dom";
import { attentionText, statusText, summaryParts, timeText, typeText } from "../../features/visitLogList/view.js";
import { ROUTES } from "../../routes.js";

export interface VisitLogRowProps {
  item: VisitLogListItem;
}

const nameOf = (item: VisitLogListItem) => (
  <>
    <span>{item.recipient.name}</span> 님
  </>
);

/**
 * "확인 필요"의 한 줄(명세 05장 CW-040): 왼쪽에 무슨 일인지, 오른쪽에 할 일.
 * 문서 줄과 PDF에서 읽은 확인 전 기록은 `CW-031`로, 그 밖의 확인 전 기록은 `ST-050`으로 갑니다.
 */
export function VisitLogTodoRow({ item }: VisitLogRowProps) {
  const { title, note, action, waiting } = attentionText(item);
  const to = item.documentId ? ROUTES.extraction(item.documentId) : item.kind === "RECORD" ? ROUTES.visitLog(item.visitLogId) : ROUTES.extractions;
  const isPdf = item.kind === "DOCUMENT" || item.source === "PDF";
  return (
    <Link className="cn-listrow past cn-todorow" to={to}>
      <span className="cn-listrow-text">
        <span className="cn-listrow-head">
          <strong className="cn-listrow-name">{nameOf(item)}</strong>
          {isPdf ? <Badge tone="gray">PDF</Badge> : null}
        </span>
        <span className="cn-listrow-state">{title}</span>
        <span className="cn-listrow-meta">{note}</span>
      </span>
      <span className={waiting ? "cn-todorow-go wait" : "cn-todorow-go"}>{action}</span>
    </Link>
  );
}

/** 날짜별 기록의 한 줄: 대상자, 방문·전화, 입력 경로(PDF일 때만), 상태, 시간, 건강·식사·복약·정서 글자 한 줄. */
export function VisitLogRow({ item }: VisitLogRowProps) {
  if (item.kind === "DOCUMENT") return <VisitLogTodoRow item={item} />;
  const type = typeText(item);
  const time = timeText(item);
  const summary = summaryParts(item);
  return (
    <ListRow
      as={Link}
      to={ROUTES.visitLog(item.visitLogId)}
      name={nameOf(item)}
      chips={
        <>
          {type ? <Badge tone="gray">{type}</Badge> : null}
          {item.source === "PDF" ? <Badge tone="gray">PDF</Badge> : null}
        </>
      }
      result={statusText(item)}
      resultTodo
      meta={
        <>
          {time}
          {time && summary.length > 0 ? <br /> : null}
          {summary.map((part, index) => (
            <Fragment key={part.name}>
              {index > 0 ? " · " : null}
              {part.name}{" "}
              {part.tone === "usual" ? part.value : <b className={part.tone === "alert" ? "alert" : undefined}>{part.value}</b>}
            </Fragment>
          ))}
        </>
      }
    />
  );
}
