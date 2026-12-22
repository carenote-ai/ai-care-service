import { Card, InfoRows, formatKstDateTime } from "@ai-care/ui";
import type { DailyReportContent, IncidentReportContent } from "@ai-care/contracts";
import { Link } from "react-router-dom";
import { ROUTES } from "../../routes.js";
import { Sentence, SentenceCard } from "./Editing.js";
import {
  ANOMALY_LABEL,
  INCIDENT_HANDLING_LABEL,
  LEGACY_INCIDENT_TEXT,
  REPORT_INCIDENT_STATUS_LABEL,
  REPORT_OUTCOME_LABEL,
  activityText,
  anomalyCardLines,
  emotionText,
  healthText,
  mealText,
  medicationText,
} from "./labels.js";

const EMPTY = "-";
const timeFormat = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** 감지 시각(ISO)을 한국 시각 `HH:mm`으로. 옛 보고서처럼 값이 없으면 "-". */
function kstTime(at: string | undefined): string {
  if (!at) return EMPTY;
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? EMPTY : timeFormat.format(time);
}

/**
 * 구성 6 낙상 의심 이벤트: 시각 · 사건 번호 · 상태 · 처리 · 결과 분류(값이 있을 때만). 옛 보고서에 없는 칸은 "-".
 * 사건 보고서(`reportId`)가 있으면 줄 끝에 "사건 보고서 보기" 링크를 둡니다. `null`이면(사건 보고서를 아직 만들기 전) 링크 없이 글자만 보입니다.
 * 링크는 보고서 검토 화면(`/sw/reports/{reportId}`)으로 갑니다. 사건 보고서면 같은 화면이 사건 보고서 본문(`SW-031`)을 그립니다.
 */
function IncidentEvents({ incidents }: { incidents: DailyReportContent["incidents"] }) {
  if (incidents.length === 0) return <p className="text-fg-subtle">없음</p>;
  return (
    <ul className="flex flex-col gap-2">
      {incidents.map((incident) => (
        <li key={incident.incidentId} className="flex flex-wrap items-baseline gap-x-2">
          <span>
            {[
              kstTime(incident.detectedAt),
              incident.displayNo,
              incident.status ? REPORT_INCIDENT_STATUS_LABEL[incident.status] : EMPTY,
              incident.handling ? INCIDENT_HANDLING_LABEL[incident.handling] : EMPTY,
              ...(incident.outcome ? [REPORT_OUTCOME_LABEL[incident.outcome]] : []),
            ].join(" · ")}
          </span>
          {incident.reportId ? (
            <Link className="text-fg-primary underline" to={ROUTES.socialWorkerReport(incident.reportId)}>
              사건 보고서 보기
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function VisitLogHeader({ log }: { log: DailyReportContent["visitLogs"][number] }) {
  return (
    <div>
      <strong>{log.serviceName}</strong>
      <span className="text-meta text-fg-subtle">
        {" "}
        {log.startTime ?? "?"}~{log.endTime ?? "?"}
      </span>
    </div>
  );
}

/** 일일 리포트 본문(구성 0~7)과 보호자 문장. 수치·표는 코드가 계산한 값이라 고칠 수 없고, 문장은 편집 중인 화면에서만 고칩니다. */
export function DailyBody({ content, date }: { content: DailyReportContent; date: string }) {
  const { header, overallStatus: s, activity, visitLogs, anomalies, incidents, recommendations } = content;
  const p = activity.postureMinutes;
  return (
    <>
      <Card title="대상자와 날짜" titleAs="h2">
        <InfoRows
          rows={[
            { label: "누가", value: header.who },
            { label: "언제", value: header.when },
            { label: "어디서", value: header.where.join(", ") || "기록 없음" },
            { label: "무엇을", value: header.what },
          ]}
        />
      </Card>
      <SentenceCard
        title="오늘의 한 줄 요약"
        titleSub={date}
        label="한 줄 요약"
        path="summaryLine.text"
        text={content.summaryLine.text}
        source={content.summaryLine.source}
      />
      <Card title="종합 상태" titleAs="h2">
        <InfoRows
          rows={[
            { label: "활동", value: activityText(s.activity) },
            { label: "건강", value: healthText(s.health) },
            { label: "식사", value: `${mealText(s.meal)}${s.mealCount !== null ? ` (${s.mealCount}끼)` : ""}` },
            { label: "복약", value: medicationText(s.medication) },
            { label: "정서", value: emotionText(s.emotion) },
          ]}
        />
      </Card>
      <Card title="활동 요약" titleAs="h2">
        {p === null ? (
          <p className="text-fg-subtle">기록 없음</p>
        ) : (
          <>
            <InfoRows
              rows={(
                [
                  ["서 있음", "standing"],
                  ["앉아 있음", "sitting"],
                  ["누워 있음", "lying"],
                  ["자리 비움", "absent"],
                ] as const
              ).map(([label, key]) => ({
                label,
                value: activity.baseline ? `${p[key]}분 (평소 ${activity.baseline.postureMinutesAvg[key]}분)` : `${p[key]}분`,
              }))}
            />
            {/* 평소 대비(F-RPT-11): 최근 n일 같은 시간대 평균. 자료가 n일보다 적으면 `baseline`이 null이라 "비교 자료 부족"입니다. */}
            <p className="mt-2 text-fg-subtle">
              {activity.baseline
                ? `평소 대비: 최근 ${activity.baseline.days}일 평균과 비교했습니다. 누워 있던 시간은 평균의 ${activity.baseline.lyingRatio}배입니다.`
                : "평소 대비: 비교 자료 부족"}
            </p>
          </>
        )}
      </Card>
      {visitLogs.length === 1 ? (
        // 기록이 하나면 고치기 아이콘을 카드 제목 오른쪽에 둡니다(12/22 사용자 결정). 여럿이면 기록마다 머리말 줄 오른쪽에 둡니다.
        <SentenceCard
          title="안부확인 기록"
          lead={<VisitLogHeader log={visitLogs[0]!} />}
          label="업무 내용"
          path="visitLogs.0.workSummary.text"
          text={visitLogs[0]!.workSummary.text}
          source={visitLogs[0]!.workSummary.source}
        />
      ) : (
        <Card title="안부확인 기록" titleAs="h2">
          {visitLogs.length === 0 ? (
            <p className="text-fg-subtle">기록 없음</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {visitLogs.map((log, i) => (
                <li key={log.visitLogId}>
                  <Sentence
                    header={<VisitLogHeader log={log} />}
                    label="업무 내용"
                    path={`visitLogs.${i}.workSummary.text`}
                    text={log.workSummary.text}
                    source={log.workSummary.source}
                  />
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      <Card title="이상 징후" titleAs="h2">
        {anomalies.length === 0 ? (
          <p className="text-fg-subtle">없음</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {anomalies.map((anomaly, i) => {
              // 옛 보고서의 사건 문장은 한 줄로 묶어 보이고 고치지 않습니다.
              if (anomaly.code === "INCIDENT_TODAY" && anomaly.text === LEGACY_INCIDENT_TEXT) {
                if (anomalies.findIndex((a) => a.code === anomaly.code && a.text === anomaly.text) !== i) return null;
                return <li key={i}>{anomalyCardLines(anomalies.filter((a) => a.text === anomaly.text))[0]}</li>;
              }
              return (
                <li key={i}>
                  <Sentence label={`이상 징후 ${i + 1}`} path={`anomalies.${i}.text`} text={anomaly.text || ANOMALY_LABEL[anomaly.code]} />
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card title="낙상 의심 이벤트" titleAs="h2">
        <IncidentEvents incidents={incidents} />
      </Card>
      <Card title="권고 사항" titleAs="h2">
        {recommendations.length === 0 ? (
          <p className="text-fg-subtle">없음</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {recommendations.map((r, i) => (
              <li key={i}>
                <Sentence label={`권고 ${i + 1}`} path={`recommendations.${i}.text`} text={r.text} source="AI" />
              </li>
            ))}
          </ul>
        )}
      </Card>
      {content.guardian ? (
        <SentenceCard title="보호자에게 보내는 문장" label="보호자 한 줄 요약" path="guardian.summaryLine" text={content.guardian.summaryLine}>
          {content.guardian.recommendations.map((text, i) => (
            <Sentence key={i} label={`보호자 권고 ${i + 1}`} path={`guardian.recommendations.${i}`} text={text} />
          ))}
        </SentenceCard>
      ) : null}
    </>
  );
}

/** 안쪽 필드가 명세에 없는 구성(F-RPT-03)은 글자와 수만 보입니다. 키 이름(영어)은 화면에 내지 않습니다. */
export function PlainSection({ title, value }: { title: string; value: unknown }) {
  const lines = plainLines(value);
  return (
    <Card title={title} titleAs="h2">
      {lines.length === 0 ? (
        <p className="text-fg-subtle">기록 없음</p>
      ) : (
        <ul>
          {lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function plainLines(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(plainLines);
  if (typeof value !== "object" || value === null) return [];
  // 출처 표시(`source`)는 내용이 아닙니다.
  return Object.entries(value).flatMap(([key, v]) => (key === "source" ? [] : plainLines(v)));
}

/**
 * 사건 보고서 본문(F-RPT-03 구성 0~7). 담당자 입력 칸은 원인·이송 병원·보호자 연락 결과·향후 계획 넷입니다.
 * 결과 분류는 읽기만 하고, 입력 칸과 저장은 #160이 채웁니다. 전달본에는 결과 분류가 없어 `outcomeText`를 `null`로 주면 카드를 두지 않습니다.
 */
export function IncidentBody({ content, outcomeText }: { content: IncidentReportContent; outcomeText: string | null }) {
  const a = content.accident;
  return (
    <>
      <PlainSection title="요약" value={content.summary} />
      <PlainSection title="수행기관" value={content.agency} />
      <PlainSection title="대상자" value={content.recipient} />
      <PlainSection title="생활환경·비상연락망" value={content.environment} />
      <Card title="사고 경위와 조치" titleAs="h2">
        <InfoRows
          rows={[
            { label: "사고 유형", value: a.accidentTypes.join(", ") || "기록 없음" },
            { label: "장소", value: a.place ?? "기록 없음" },
            { label: "발생", value: formatKstDateTime(a.occurredAt) },
            { label: "발견", value: `${formatKstDateTime(a.foundAt)} · ${a.foundBy}` },
          ]}
        />
        <h3>원인</h3>
        <Sentence label="원인" path="accident.cause" text={a.cause} />
        <h3>향후 계획</h3>
        <Sentence label="향후 계획" path="accident.plan.text" text={a.plan?.text ?? null} source={a.plan?.source} />
        <h3>이송 병원</h3>
        <Sentence label="이송 병원" path="accident.hospital" text={a.hospital} />
        <h3>보호자 연락 결과</h3>
        <Sentence label="보호자 연락 결과" path="accident.guardianContactResult" text={a.guardianContactResult} />
      </Card>
      <PlainSection title="담당자 판단" value={content.judgement} />
      <PlainSection title="결과 확인" value={content.result} />
      {outcomeText === null ? null : (
        <Card title="결과 분류" titleAs="h2">
          <p>{outcomeText}</p>
        </Card>
      )}
    </>
  );
}
