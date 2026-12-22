import type { GuardianReportListItem } from "@ai-care/contracts";
import { Badge, RowLink, formatKstDate } from "@ai-care/ui";
import { Link } from "react-router-dom";
import { ROUTES } from "../../routes.js";
import { REPORT_TYPE_LABEL } from "./labels.js";

/** 보호자가 받은 보고서 줄(명세 05장 `GD-030`·`GD-010`). 누르면 `GD-031`. `compact`는 홈의 짧은 줄(종류, 이름 • 날짜)입니다. */
export function GuardianReportRows({ items, compact = false }: { items: readonly GuardianReportListItem[]; compact?: boolean }) {
  return (
    <ul className="flex flex-col">
      {items.map((item) => (
        <li key={item.id} className="border-b border-divider last:border-b-0">
          {compact ? (
            // 홈의 짧은 줄도 보고서 목록과 같은 RowLink 모양(아이콘 없음, 12/21 사용자 결정)
            <RowLink
              as={Link}
              to={ROUTES.guardianReportView(item.id)}
              title={`${item.isTest ? "[테스트] " : ""}${REPORT_TYPE_LABEL[item.type]}`}
              chips={
                <>
                  <span className="cn-rowlink-meta">{`${item.recipient.name} 님 • ${formatKstDate(item.date)}`}</span>
                  {item.isNew ? <Badge tone="success">새 글</Badge> : null}
                </>
              }
            />
          ) : (
          <RowLink
            as={Link}
            to={ROUTES.guardianReportView(item.id)}
            title={
              <>
                {item.isTest ? "[테스트] " : ""}
                {/* 달 제목(2026년 12월) 아래 줄이라 연도·달을 되풀이하지 않고 "12월 20일"만 보입니다. */}
                {`${Number(item.date.slice(5, 7))}월 ${Number(item.date.slice(8, 10))}일`}
              </>
            }
            chips={
              <>
                <Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>
                {item.isNew ? <Badge tone="success">새 글</Badge> : null}
                <span className="cn-rowlink-meta">{item.recipient.name}</span>
              </>
            }
          >
            <span>{item.summaryLine}</span>
          </RowLink>
          )}
        </li>
      ))}
    </ul>
  );
}
