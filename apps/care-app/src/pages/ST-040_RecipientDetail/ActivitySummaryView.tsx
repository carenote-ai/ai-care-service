import type { RecipientActivity } from "@ai-care/contracts";
import { InfoRows, StatGrid } from "@ai-care/ui";
import { LOCATION_LABEL, durationText, postureItems } from "../../features/recipient/view.js";

/** 자세별 시간과 카메라(방)별 활동 시간. 개요(오늘)와 활동 탭(고른 날짜)이 함께 씁니다. */
export function ActivitySummaryView({ activity }: { activity: RecipientActivity }) {
  return (
    <>
      <StatGrid label="자세별 시간" items={postureItems(activity)} />
      {activity.cameras.length === 0 ? (
        <p>사람이 보인 카메라가 없습니다.</p>
      ) : (
        <InfoRows
          label="카메라(방)별 활동 시간"
          rows={activity.cameras.map((camera) => ({
            label: `${LOCATION_LABEL[camera.location]} · ${camera.label}`,
            value: durationText(camera.activeMinutes),
          }))}
        />
      )}
    </>
  );
}
