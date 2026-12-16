import type { GuardianReportListItem } from "@ai-care/contracts";
import { Badge, Icon, IconRow, formatKstDate } from "@ai-care/ui";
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
            <Link className="block py-3 no-underline" to={ROUTES.guardianReportView(item.id)}>
              <IconRow
                leading="file"
                title={`${item.isTest ? "[테스트] " : ""}${REPORT_TYPE_LABEL[item.type]}`}
                sub={
                  <span className="flex flex-wrap items-center gap-2">
                    {item.recipient.name} 님 • {formatKstDate(item.date)}
                    {item.isNew ? <Badge tone="success">새 글</Badge> : null}
                  </span>
                }
              />
            </Link>
          ) : (
          <Link className="flex flex-col gap-1 py-3 text-fg-strong no-underline" to={ROUTES.guardianReportView(item.id)}>
            <span className="flex items-center justify-between gap-3">
              <strong>
                {item.isTest ? "[테스트] " : ""}
                {formatKstDate(item.date)}
              </strong>
              <Icon name="angle" className="cn-chevron" />
            </span>
            <span className="flex flex-wrap items-center gap-2">
              <Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>
              {item.isNew ? <Badge tone="success">새 글</Badge> : null}
              <span className="text-meta text-fg-subtle">{item.recipient.name}</span>
            </span>
            <span>{item.summaryLine}</span>
          </Link>
          )}
        </li>
      ))}
    </ul>
  );
}
