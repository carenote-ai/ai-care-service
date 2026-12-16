// 대상자 상세(ST-040)의 글자 (명세 05장 ST-040).
import type { CameraLocation, CareGroup, RecipientActivity, RecipientStaffDetail } from "@ai-care/contracts";

export const CARE_GROUP_LABEL: Record<CareGroup, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };
export const LOCATION_LABEL: Record<CameraLocation, string> = { BEDROOM: "침실", LIVING_ROOM: "거실", ENTRANCE: "현관", KITCHEN: "주방", OTHER: "기타" };

type Assignee = RecipientStaffDetail["assignees"][number];

/** "1차 · 생활지원사" 같은 담당 이름표. */
export function assigneeRole(assignee: Assignee): string {
  const role = assignee.role === "SOCIAL_WORKER" ? "사회복지사" : "생활지원사";
  return assignee.alertPriority === null ? role : `${assignee.alertPriority}차 · ${role}`;
}

/** 분을 "2시간 5분"으로. */
export function durationText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}분`;
  return minutes % 60 === 0 ? `${hours}시간` : `${hours}시간 ${minutes % 60}분`;
}

/** 자세별 시간. `strength`는 한 줄 막대에서 같은 초록의 진하기입니다(`[제안]`, 부록 B). */
export function postureItems(activity: RecipientActivity) {
  const { standing, sitting, lying, absent } = activity.postureMinutes;
  return [
    { label: "서 있음", minutes: standing, strength: 1 },
    { label: "앉음", minutes: sitting, strength: 0.6 },
    { label: "누움", minutes: lying, strength: 0.3 },
    { label: "화면에 없음", minutes: absent, strength: 0 },
  ];
}

export const HOUR_SPAN = 2;

/** 시간대별 활동량 24칸을 2시간 단위 12칸으로. 자료가 있는 시간의 평균이고, 한 시간이라도 끊겼으면 회색입니다. */
export function hourBuckets(hourly: RecipientActivity["hourly"]) {
  return Array.from({ length: 24 / HOUR_SPAN }, (_, index) => {
    const hour = index * HOUR_SPAN;
    const hours = hourly.filter((h) => h.hour >= hour && h.hour < hour + HOUR_SPAN);
    const values = hours.flatMap((h) => (h.activityIndex === null ? [] : [h.activityIndex]));
    return {
      hour,
      value: values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length,
      muted: hours.some((h) => h.isDisconnected),
    };
  });
}
