import type { RecipientStaffDetail } from "@ai-care/contracts";
import { Card } from "@ai-care/ui";
import { useQuery } from "@tanstack/react-query";
import { ACTIVATION_LABEL, ACTIVATION_ORDER, ACTIVATION_TODO } from "../../features/recipient/activation.js";
import { useServices } from "../../session/SessionProvider.js";

/**
 * 준비 중 대상자의 "운영 준비 중" 체크리스트 (명세 05장 `ST-040` 개요, 02 F-RCP-02 7번, 부록 B 356번 `[제안]`).
 * 맞은 조건은 체크, 빠진 조건은 할 일 한 줄입니다. 1·2차 알림 수신이 빠졌으면 배정 조회의 `isAlertReachable`로 사람을 찾아 이름을 보입니다.
 */
export function ActivationChecklist({ recipient }: { recipient: RecipientStaffDetail }) {
  const { api } = useServices();
  const missing = recipient.activationMissing ?? [];
  const needsWho = missing.includes("ALERT_UNREACHABLE") && !missing.includes("ASSIGNMENT");
  const assignments = useQuery({
    queryKey: ["recipients", "assignments", recipient.id],
    queryFn: () => api.listRecipientAssignments(recipient.id),
    enabled: needsWho,
  });
  const unreachable = (assignments.data ?? []).filter((a) => a.alertPriority !== null && !a.isAlertReachable).map((a) => a.name);

  return (
    <Card title="운영 준비 중" aside={missing.length > 0 ? `남은 조건 ${missing.length}개` : undefined}>
      <p>다섯 조건이 모두 맞으면 자동으로 운영이 시작됩니다. 지금은 낙상 알림이 가지 않습니다.</p>
      <ul className="flex flex-col gap-1" aria-label="운영 준비 조건">
        {ACTIVATION_ORDER.map((key) => {
          const isMissing = missing.includes(key);
          const who = key === "ALERT_UNREACHABLE" && isMissing && unreachable.length > 0 ? `${unreachable.join(", ")} 님 알림 권한 필요` : null;
          return (
            <li key={key} className="flex flex-col">
              <span>
                <span aria-hidden="true">{isMissing ? "☐ " : "☑ "}</span>
                <span className={isMissing ? "font-bold" : undefined}>{ACTIVATION_LABEL[key]}</span>
                <span className="sr-only">{isMissing ? " (남음)" : " (완료)"}</span>
              </span>
              {isMissing ? <span className="pl-6">{who ?? ACTIVATION_TODO[key]}</span> : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
