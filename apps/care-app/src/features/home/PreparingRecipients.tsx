import { Card, ListState } from "@ai-care/ui";
import { Link } from "react-router-dom";
import { ROUTES } from "../../routes.js";
import { ACTIVATION_FIRST_TODO, sortMissing } from "../recipient/activation.js";
import { usePreparingRecipients } from "./queries.js";

/**
 * CW-010 5번 "운영 준비 중" 구역 (명세 05장, 부록 B 356번 `[제안]`). 배정된 준비 중 대상자가 있을 때만 보입니다.
 * 줄: 성명, "남은 조건 n개"와 첫 할 일. 누르면 `ST-040`. 운영 중이 되면 서버 목록에서 빠져 "오늘 대상자"로 옮겨 갑니다.
 * 위쪽 요약 숫자에는 넣지 않습니다. 이 구역을 받지 못해도 홈의 나머지는 그대로 보이게 오류는 줄 하나로 줄여 보입니다.
 */
export function PreparingRecipients() {
  const preparing = usePreparingRecipients();
  const items = preparing.data ?? [];
  if (preparing.isPending || (!preparing.isError && items.length === 0)) {
    return null;
  }
  return (
    <Card title="운영 준비 중" aside={items.length > 0 ? `${items.length}명` : undefined}>
      {preparing.isError ? (
        <ListState state="error" onRetry={() => void preparing.refetch()} />
      ) : (
        <ul className="flex flex-col gap-2" aria-label="운영 준비 중 대상자">
          {items.map((item) => {
            const missing = sortMissing(item.activationMissing ?? []);
            const first = missing[0];
            return (
              <li key={item.id}>
                <Link className="flex items-center justify-between gap-3 py-2" to={ROUTES.recipient(item.id)}>
                  <strong>{item.name}</strong>
                  <span>{first ? `남은 조건 ${missing.length}개 · ${ACTIVATION_FIRST_TODO[first]}` : "곧 운영이 시작됩니다"}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
