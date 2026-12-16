import { Button, Card, HourBars, ListState, TextInput } from "@ai-care/ui";
import { useState } from "react";
import { useRecipientActivity } from "../../features/recipient/queries.js";
import { HOUR_SPAN, LOCATION_LABEL, durationText, hourBuckets, postureItems } from "../../features/recipient/view.js";

const DAY_MS = 86_400_000;
const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const todayKst = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);

/** 활동 탭: 날짜 선택, 자세별 시간, 카메라(방)별 활동 시간, 2시간 단위 활동량(끊긴 시간대는 회색, `[제안]`). */
export function ActivityTab({ recipientId }: { recipientId: string }) {
  const [date, setDate] = useState<string | undefined>(undefined);
  const activity = useRecipientActivity(recipientId, date);
  const shown = date ?? activity.data?.date;
  return (
    <>
      <div className="flex items-end gap-2">
        <Button variant="tertiary" size="medium" aria-label="앞날" disabled={!shown} onClick={() => setDate(shiftDate(shown!, -1))}>
          ‹
        </Button>
        <div className="flex-1">
          <TextInput label="날짜" type="date" value={shown ?? ""} max={todayKst()} onChange={(e) => setDate(e.target.value || undefined)} />
        </div>
        <Button variant="tertiary" size="medium" aria-label="뒷날" disabled={!shown || date === undefined || shown >= todayKst()} onClick={() => setDate(shiftDate(shown!, 1))}>
          ›
        </Button>
      </div>
      {activity.isPending ? (
        <ListState state="loading" />
      ) : !activity.data ? (
        <ListState state="error" onRetry={() => void activity.refetch()} />
      ) : (
        <ActivityCards activity={activity.data} />
      )}
    </>
  );
}

function ActivityCards({ activity }: { activity: NonNullable<ReturnType<typeof useRecipientActivity>["data"]> }) {
  const postures = postureItems(activity);
  const total = postures.reduce((sum, p) => sum + p.minutes, 0);
  const longest = Math.max(1, ...activity.cameras.map((c) => c.activeMinutes));
  const buckets = hourBuckets(activity.hourly);
  return (
    <>
      <Card title="자세별 시간">
        <div className="cn-stackbar" aria-hidden="true">
          {postures.map((p) => (p.strength > 0 && total > 0 ? <span key={p.label} style={{ width: `${(p.minutes / total) * 100}%`, opacity: p.strength }} /> : null))}
        </div>
        <ul className="flex flex-col gap-1">
          {postures.map((p) => (
            <li key={p.label} className="flex justify-between gap-2">
              <span>{p.label}</span>
              <strong>{durationText(p.minutes)}</strong>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="카메라(방)별 활동 시간">
        {activity.cameras.length === 0 ? (
          <p>사람이 보인 카메라가 없습니다.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {activity.cameras.map((camera) => (
              <li key={camera.deviceId} className="flex items-center gap-3">
                <span>{`${LOCATION_LABEL[camera.location]} · ${camera.label}`}</span>
                <span className="cn-meter" aria-hidden="true">
                  <span style={{ width: `${(camera.activeMinutes / longest) * 100}%` }} />
                </span>
                <strong>{durationText(camera.activeMinutes)}</strong>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="시간대별 활동량">
        <HourBars label="시간대별 활동량" span={HOUR_SPAN} bars={buckets} />
        {buckets.some((b) => b.muted) ? (
          <p className="flex items-center gap-2">
            <span className="size-3 bg-divider" aria-hidden="true" />
            기기가 끊겨 있던 시간
          </p>
        ) : null}
      </Card>
    </>
  );
}
