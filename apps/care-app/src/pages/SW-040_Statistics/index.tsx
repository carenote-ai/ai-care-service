import { Alert, Card, ForbiddenNotice, ListState, StatGrid, TextInput } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { isForbidden, type StatisticsResponse } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { formatDuration, formatRatio, PERIOD_PRESETS, periodQuery, presetRange, type PeriodPreset } from "../../features/statistics/period.js";
import { useStatistics } from "../../features/statistics/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

const TYPE_LABEL = { FALL: "낙상", HELP_REQUEST: "도움 요청", LYING_LONG: "오래 누움" } as const;
const OUTCOME_LABEL = { REAL_FALL: "실제 낙상", FALSE_ALARM: "오탐", OTHER: "기타", UNCLASSIFIED: "분류 전" } as const;
const CLOSING_LABEL = { FIRST_STEP: "1차에서 종료", SECOND_STEP: "2차에서 종료", CALL_119: "119 전환", OPEN: "진행 중" } as const;

/** 막대 한 줄: 이름과 값을 한 줄에, 아래에 얇은 막대(길이는 `fraction` 0~1) */
function BarRow({ label, value, fraction }: { label: string; value: string; fraction: number }) {
  const width = Math.max(0, Math.min(1, fraction)) * 100;
  return (
    <li className="cn-bar">
      <span className="cn-bar-head">
        <span className="cn-bar-label">{label}</span>
        <strong className="cn-bar-value">{value}</strong>
      </span>
      <span className="cn-bar-track" aria-hidden="true">
        {width > 0 ? <span className="cn-bar-fill" style={{ width: `${width}%` }} /> : null}
      </span>
    </li>
  );
}

/** 건수 막대 목록: 가장 큰 건수를 꽉 찬 길이로 */
function BarList({ rows }: { rows: ReadonlyArray<{ label: string; count: number }> }) {
  const max = Math.max(0, ...rows.map((row) => row.count));
  return (
    <ul className="cn-bars">
      {rows.map((row) => (
        <BarRow key={row.label} label={row.label} value={`${row.count}건`} fraction={max > 0 ? row.count / max : 0} />
      ))}
    </ul>
  );
}

function DurationStats({ duration }: { duration: StatisticsResponse["reportApproval"] }) {
  return duration.count === 0 ? (
    <p className="text-meta text-fg-subtle">집계할 건이 없습니다.</p>
  ) : (
    <StatGrid
      label="시간 통계"
      items={[
        { label: "평균", value: formatDuration(duration.averageSec) },
        { label: "중앙값", value: formatDuration(duration.medianSec) },
        { label: "건수", value: duration.count, unit: "건" },
      ]}
    />
  );
}

/** 카드 한 장으로 따로 놓는 시간 통계 */
function DurationCard({ title, duration }: { title: string; duration: StatisticsResponse["reportApproval"] }) {
  return (
    <Card title={title} titleAs="h3">
      <DurationStats duration={duration} />
    </Card>
  );
}

/** 다른 카드 안의 소제목 + 시간 통계. 카드를 또 두면 안쪽 여백만큼 글이 들여쓰이므로 "종류별"처럼 소제목(cn-subhead)으로 둡니다. */
function DurationSection({ title, duration }: { title: string; duration: StatisticsResponse["reportApproval"] }) {
  return (
    <div>
      <h3 className="cn-subhead mb-3">{title}</h3>
      <DurationStats duration={duration} />
    </div>
  );
}

function StatisticsBody({ data }: { data: StatisticsResponse }) {
  const { incidents, responseTimes, closing, reportApproval } = data;
  return (
    <div className="flex flex-col gap-3">
      <Card title="사건 수" titleAs="h2">
        <StatGrid
          label="사건 수 요약"
          items={[
            { label: "전체", value: incidents.total, unit: "건" },
            { label: "오탐률", value: formatRatio(incidents.falseAlarmRate) },
            { label: "복구 뒤 이어 간 사건", value: incidents.resumedCount, unit: "건" },
          ]}
        />
        <p className="cn-statnote">오탐률은 오탐 ÷ 결과를 분류한 사건입니다. 복구 뒤 이어 간 사건은 응답 시간에서 뺍니다.</p>
        <h3 className="cn-subhead mb-3 mt-5">종류별</h3>
        <BarList rows={(Object.keys(TYPE_LABEL) as Array<keyof typeof TYPE_LABEL>).map((key) => ({ label: TYPE_LABEL[key], count: incidents.byType[key] }))} />
        <h3 className="cn-subhead mb-3 mt-5">결과별</h3>
        <BarList rows={(Object.keys(OUTCOME_LABEL) as Array<keyof typeof OUTCOME_LABEL>).map((key) => ({ label: OUTCOME_LABEL[key], count: incidents.byOutcome[key] }))} />
      </Card>
      <Card title="응답 시간" titleAs="h2">
        <p className="cn-statnote mb-4">첫 발송부터 첫 열람·첫 조치까지입니다. 복구 뒤 이어 간 사건은 뺍니다.</p>
        <div className="flex flex-col gap-5">
          <DurationSection title="발송 → 열람" duration={responseTimes.sentToRead} />
          <DurationSection title="발송 → 조치" duration={responseTimes.sentToAction} />
        </div>
      </Card>
      <Card title="단계별 종료 비율" titleAs="h2">
        <ul className="cn-bars mt-3">
          {(Object.keys(CLOSING_LABEL) as Array<keyof typeof CLOSING_LABEL>).map((key) => (
            <BarRow key={key} label={CLOSING_LABEL[key]} value={`${closing[key].count}건 · ${formatRatio(closing[key].ratio)}`} fraction={closing[key].ratio ?? 0} />
          ))}
        </ul>
      </Card>
      <DurationCard title="보고서 승인까지 걸린 시간" duration={reportApproval} />
    </div>
  );
}

/**
 * SW-040 통계(명세 05장, 04 F-MON-04): 기간 선택, 사건 수(종류·결과별 막대), 오탐률, 응답 시간, 단계별 종료 비율, 보고서 승인까지 걸린 시간.
 * 기간은 한국 시간 날짜 단위입니다. 집계는 서버가 하고(배정 대상자 범위, 테스트 사건 제외) 화면은 받은 숫자를 그대로 보입니다.
 */
export function Statistics() {
  const navigate = useNavigate();
  const { me } = useSession();
  const [preset, setPreset] = useState<PeriodPreset>("week");
  const initial = useMemo(() => presetRange("week", new Date()), []);
  const [custom, setCustom] = useState(initial);
  const range = preset === "custom" ? custom : presetRange(preset, new Date());
  const isRangeValid = range.fromDate !== "" && range.toDate !== "" && range.fromDate <= range.toDate;
  const query = useMemo(() => periodQuery(isRangeValid ? range.fromDate : initial.fromDate, isRangeValid ? range.toDate : initial.toDate), [isRangeValid, range.fromDate, range.toDate, initial]);
  const stats = useStatistics(query);

  const content = !isRangeValid ? (
    <Alert tone="warning">시작 날짜는 끝 날짜보다 늦을 수 없습니다.</Alert>
  ) : stats.isPending ? (
    <ListState state="loading" />
  ) : stats.isError && !stats.data ? (
    isForbidden(stats.error) ? (
      <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)}>사회복지사만 볼 수 있는 화면입니다.</ForbiddenNotice>
    ) : (
      <ListState state="error" onRetry={() => void stats.refetch()} />
    )
  ) : stats.data ? (
    stats.data.incidents.total === 0 ? (
      <ListState state="empty" emptyMessage="이 기간에 집계할 사건이 없습니다." />
    ) : (
      <StatisticsBody data={stats.data} />
    )
  ) : null;

  return (
    <AppShell title="통계">
      <div className="cn-chiprow" role="group" aria-label="기간">
        {PERIOD_PRESETS.map((item) => (
          <button key={item.key} type="button" className={preset === item.key ? "on" : undefined} aria-pressed={preset === item.key} onClick={() => setPreset(item.key)}>
            {item.label}
          </button>
        ))}
      </div>
      {preset === "custom" ? (
        <div className="flex gap-3">
          <TextInput label="시작 날짜" type="date" value={custom.fromDate} onChange={(e) => setCustom((prev) => ({ ...prev, fromDate: e.target.value }))} />
          <TextInput label="끝 날짜" type="date" value={custom.toDate} onChange={(e) => setCustom((prev) => ({ ...prev, toDate: e.target.value }))} />
        </div>
      ) : null}
      <p className="text-meta text-fg-subtle">테스트 사건은 빼고 셉니다.</p>
      {stats.isError && stats.data ? <Alert tone="warning">최신 상태를 불러오지 못했습니다. 마지막으로 받은 통계를 보여 줍니다.</Alert> : null}
      {content}
    </AppShell>
  );
}
