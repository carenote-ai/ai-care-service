import type { GuardianDailyReportCopy, GuardianIncidentReportCopy, GuardianReportAgency, IncidentType } from "@ai-care/contracts";
import { ButtonLink, Card, HourBars, Icon, InfoRows, formatKstDate, formatKstDateTime } from "@ai-care/ui";
import { INCIDENT_HANDLING_LABEL, activityText, guardianEmotionText, healthText, mealText, medicationText } from "./labels.js";

// 보호자용 전달본이 받는 사람에게 보이는 모습 (명세 05장 `GD-031`). 전달본 미리 보기(`SW-034`)와 같이 씁니다.

const INCIDENT_TYPE: Record<IncidentType, string> = { FALL: "낙상 의심", HELP_REQUEST: "도움 요청", LYING_LONG: "장시간 누움" };

/** 보호자 그래프의 여섯 칸(4시간씩). 값은 그 칸에 자료가 있는 시각의 평균입니다. */
const DAY_PARTS = ["새벽", "아침", "오전", "오후", "저녁", "밤"];
const PART_HOURS = 24 / DAY_PARTS.length;

function dayPartBars(hourly: GuardianDailyReportCopy["activity"]["hourly"]) {
  return DAY_PARTS.map((_, part) => {
    const values = hourly.filter((h) => Math.floor(h.hour / PART_HOURS) === part).map((h) => h.activityIndex);
    return { hour: part * PART_HOURS, value: values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : null, muted: false };
  });
}

/** 기관명과 기관 대표 연락처(담당자 개인 번호가 아님) */
function Contact({ agency }: { agency: GuardianReportAgency }) {
  return (
    <Card title="기관 연락처" titleAs="h3">
      <div className="flex items-center justify-between gap-3">
        <span className="font-bold text-fg-strong">{agency.name}</span>
        {agency.phone ? (
          <ButtonLink size="small" variant="secondary" href={`tel:${agency.phone}`}>
            <Icon name="call" />
            {agency.phone}
          </ButtonLink>
        ) : null}
      </div>
    </Card>
  );
}

export function GuardianDailyView({ copy }: { copy: GuardianDailyReportCopy }) {
  const s = copy.overallStatus;
  const p = copy.activity.postureMinutes;
  return (
    <>
      <Card title={`${copy.recipientName} 어르신`} titleAs="h3" aside={formatKstDate(copy.date)}>
        <p>{copy.summaryLine}</p>
      </Card>
      <Card title="상태" titleAs="h3">
        <InfoRows
          rows={[
            { label: "활동", value: activityText(s.activity) },
            { label: "건강", value: healthText(s.health) },
            { label: "식사", value: mealText(s.meal) },
            { label: "복약", value: medicationText(s.medication) },
            { label: "정서", value: guardianEmotionText(s.emotion) },
            { label: "서 있음 · 앉음 · 누움", value: `${p.standing}분 · ${p.sitting}분 · ${p.lying}분` },
          ]}
        />
      </Card>
      {copy.activity.hourly.length > 0 ? (
        <Card title="시간대별 활동" titleAs="h3">
          <HourBars label="시간대별 활동" span={PART_HOURS} captions={DAY_PARTS} bars={dayPartBars(copy.activity.hourly)} />
        </Card>
      ) : null}
      {copy.visitLogs.length > 0 ? (
        <Card title="방문" titleAs="h3">
          {copy.visitLogs.map((v, i) => (
            <p key={i}>
              {v.serviceName} {v.startTime ?? "?"}~{v.endTime ?? "?"}
            </p>
          ))}
        </Card>
      ) : null}
      {copy.incidents.length > 0 ? (
        <Card title="있었던 일" titleAs="h3">
          {copy.incidents.map((i, n) => (
            <p key={n}>
              {[i.detectedAt ? formatKstDateTime(i.detectedAt) : null, INCIDENT_TYPE[i.type], i.handling ? INCIDENT_HANDLING_LABEL[i.handling] : null]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ))}
        </Card>
      ) : null}
      {copy.recommendations.length > 0 ? (
        <Card title="이렇게 해 주세요" titleAs="h3">
          {copy.recommendations.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </Card>
      ) : null}
      <Contact agency={copy.agency} />
    </>
  );
}

export function GuardianIncidentView({ copy }: { copy: GuardianIncidentReportCopy }) {
  return (
    <>
      <Card title={copy.recipientName ? `${copy.recipientName} 어르신` : "어르신"} titleAs="h3">
        <p>{copy.summaryLine}</p>
        <InfoRows
          rows={[
            { label: "언제", value: formatKstDateTime(copy.detectedAt) },
            { label: "어디서", value: copy.place ?? "기록 없음" },
            { label: "처리", value: copy.handling ? INCIDENT_HANDLING_LABEL[copy.handling] : "확인 중" },
            ...(copy.planSummary ? [{ label: "앞으로", value: copy.planSummary }] : []),
          ]}
        />
      </Card>
      <Contact agency={copy.agency} />
    </>
  );
}
