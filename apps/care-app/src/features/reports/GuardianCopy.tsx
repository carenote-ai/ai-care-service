import type { GuardianDailyReportCopy, GuardianIncidentReportCopy, GuardianReportAgency, IncidentType } from "@ai-care/contracts";
import { Card, HourBars, IconRow, InfoRows, formatKstDate, formatKstDateTime, formatKstTime } from "@ai-care/ui";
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

/**
 * 있었던 일의 줄. 같은 날 같은 종류가 여러 번이면 줄만 보고는 왜 반복되는지 알 수 없어서(12/21 사용자 지적):
 * - 시각이 있는 사건은 시각 순으로 한 줄씩, 맨 앞에 시각(보고서가 하루치라 날짜는 뺌)을 둡니다. 예: `10:56 · 낙상 의심 · 오탐 처리`
 * - 시각이 없는 사건(시각을 담기 전에 만든 보고서)은 종류·처리가 같은 것끼리 한 줄로 묶고 건수를 붙입니다. 예: `낙상 의심 · 7건`
 * - 같은 분에 같은 사건이 겹쳐도 한 줄로 묶고 건수를 붙입니다.
 */
export function incidentLines(incidents: GuardianDailyReportCopy["incidents"]): string[] {
  const text = (i: GuardianDailyReportCopy["incidents"][number]) =>
    [INCIDENT_TYPE[i.type], i.handling ? INCIDENT_HANDLING_LABEL[i.handling] : null].filter(Boolean).join(" · ");
  const timed = incidents
    .filter((i) => i.detectedAt)
    .sort((a, b) => Date.parse(a.detectedAt!) - Date.parse(b.detectedAt!))
    .map((i) => `${formatKstTime(i.detectedAt!)} · ${text(i)}`);
  const untimed = incidents.filter((i) => !i.detectedAt).map(text);
  // 글자가 같은 줄(같은 분의 같은 사건, 시각 없는 같은 사건)은 한 줄로 묶고 건수를 붙입니다.
  const counts = new Map<string, number>();
  for (const line of [...timed, ...untimed]) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts].map(([line, n]) => (n > 1 ? `${line} · ${n}건` : line));
}

/** 기관명과 기관 대표 연락처(담당자 개인 번호가 아님). 보호자 홈(`GD-010`)과 같은 아이콘 줄 모양입니다. */
function Contact({ agency }: { agency: GuardianReportAgency }) {
  return (
    <Card title="기관 연락처" titleAs="h3">
      <ul>
        <li>
          {agency.phone ? (
            <a className="cn-iconrow-link" href={`tel:${agency.phone}`} aria-label={`${agency.name} ${agency.phone} 전화 걸기`}>
              <IconRow title={agency.name} sub={agency.phone} trailing="call-fill" />
            </a>
          ) : (
            <p className="cn-subhead">{agency.name}</p>
          )}
        </li>
      </ul>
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
            { label: "서 있음", value: `${p.standing}분` },
            { label: "앉음", value: `${p.sitting}분` },
            { label: "누움", value: `${p.lying}분` },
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
          {incidentLines(copy.incidents).map((line) => (
            <p key={line}>{line}</p>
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
