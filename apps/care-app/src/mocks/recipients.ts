// `GET /recipients/{id}`와 `/activity`의 가짜 응답(ST-040, #120). 값은 모두 가상입니다.
import type { DashboardItem, RecipientActivity, RecipientStaffDetail } from "@ai-care/contracts";

export function mockRecipientDetail(item: DashboardItem): RecipientStaffDetail {
  return {
    id: item.id,
    recipientCode: "RC-TEST01",
    name: item.name,
    age: 81,
    gender: "여",
    careGroup: "GENERAL",
    status: "ACTIVE",
    level: item.level,
    phone: "010-0000-0001",
    assignees: [{ userId: "20000000-0000-4000-8000-000000000001", name: "가상담당자", role: "CARE_WORKER", alertPriority: 1 }],
  };
}

/** 날짜마다 다른 값: 오늘은 서 있음 65분, 다른 날짜는 10분. 3시는 끊김 */
export function mockRecipientActivity(today: string, date: string): RecipientActivity {
  const isToday = date === today;
  return {
    date,
    postureMinutes: { standing: isToday ? 65 : 10, sitting: 120, lying: 30, absent: 5 },
    cameras: [{ deviceId: "30000000-0000-4000-8000-000000000001", location: "BEDROOM", label: "안방", activeMinutes: 90 }],
    hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, activityIndex: hour === 9 ? 0.5 : null, isDisconnected: hour === 3 })),
  };
}
