import { Alert } from "@ai-care/ui";
import { Link } from "react-router-dom";
import type { IncidentDetail } from "../../api/index.js";
import { ROUTES } from "../../routes.js";

/**
 * 오탐 취소(F-INC-09)로 만든 새 사건의 띠: 원래 사건으로 가는 연결(완료 조건 "원래 사건과 새 사건이 서로 연결되어 보인다").
 * 원래 사건에서 새 사건으로 가는 연결은 `ST-031` 조치 내용의 "이어진 새 사건 보기"입니다(`close.linkedIncidentId`).
 */
export function ReopenedFromNotice({ detail }: { detail: IncidentDetail }) {
  if (!detail.reopenedFromId) return null;
  return (
    <Alert tone="info">
      <div className="flex flex-wrap items-center gap-2">
        <span>오탐 취소로 다시 연 사건입니다.</span>
        <Link className="text-fg-primary underline" to={ROUTES.incident(detail.reopenedFromId)}>
          원래 사건 보기
        </Link>
      </div>
    </Alert>
  );
}
