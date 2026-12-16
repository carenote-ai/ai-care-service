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

export function postureItems(activity: RecipientActivity) {
  const { standing, sitting, lying, absent } = activity.postureMinutes;
  return [
    { label: "서 있음", value: durationText(standing) },
    { label: "앉음", value: durationText(sitting) },
    { label: "누움", value: durationText(lying) },
    { label: "화면에 없음", value: durationText(absent) },
  ];
}
