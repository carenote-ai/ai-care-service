import { Card, HourBars, ListState, TextInput } from "@ai-care/ui";
import { useState } from "react";
import { useRecipientActivity } from "../../features/recipient/queries.js";
import { ActivitySummaryView } from "./ActivitySummaryView.js";

/** 활동 탭: 날짜 선택, 자세별 시간, 카메라(방)별 활동 시간, 시간대별 활동량(끊긴 시간대는 회색, `[제안]`). */
export function ActivityTab({ recipientId }: { recipientId: string }) {
  const [date, setDate] = useState<string | undefined>(undefined);
  const activity = useRecipientActivity(recipientId, date);
  return (
    <Card>
      <TextInput label="날짜" type="date" value={date ?? activity.data?.date ?? ""} onChange={(e) => setDate(e.target.value || undefined)} />
      {activity.isPending ? (
        <ListState state="loading" />
      ) : !activity.data ? (
        <ListState state="error" onRetry={() => void activity.refetch()} />
      ) : (
        <>
          <ActivitySummaryView activity={activity.data} />
          <HourBars
            label="시간대별 활동량"
            bars={activity.data.hourly.map((h) => ({ hour: h.hour, value: h.activityIndex, muted: h.isDisconnected }))}
          />
          <p>회색 시간대는 기기가 끊겨 있던 때가 있는 시간입니다.</p>
        </>
      )}
    </Card>
  );
}
