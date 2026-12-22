import type { DashboardBadge, DashboardItem } from "@ai-care/contracts";
import {
  Badge,
  Button,
  CardGrid,
  ChoiceChips,
  ForbiddenNotice,
  ListState,
  StatTile,
  StatusCard,
  TextInput,
  formatKstTime,
  type BadgeTone,
} from "@ai-care/ui";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { AlertSettingsBanner } from "../../components/AlertSettingsBanner.js";
import { AppShell } from "../../components/AppShell.js";
import { useDashboard } from "../../features/dashboard/queries.js";
import { DASHBOARD_FILTER_OPTIONS, visibleCards, type DashboardFilter } from "../../features/dashboard/view.js";
import { HomeIncidentCards } from "../../features/home/HomeIncidentCards.js";
import { incidentListPath } from "../../features/incidentList/filters.js";
import { ROUTES } from "../../routes.js";

/** 사건 종류 글자(긴급 창·사건 카드와 같음) */
const TYPE_LABEL: Record<NonNullable<DashboardItem["activeIncident"]>["type"], string> = {
  FALL: "낙상 의심",
  HELP_REQUEST: "도움 요청",
  LYING_LONG: "누움 확인 요청",
};

/**
 * 카드의 배지 글자와 색(명세 06장 8-4 `badges`). 진행 중 사건(`INCIDENT_ACTIVE`)은 배지 대신 누르는 버튼으로 보입니다.
 * `FALSE_CALL_WARNING`은 관리자에게만 오는 배지라 이 화면에 오지 않지만, 와도 글자로 보입니다.
 */
const BADGE: Record<Exclude<DashboardBadge, "INCIDENT_ACTIVE">, { label: string; tone: BadgeTone }> = {
  INCIDENT_UNOBSERVED: { label: "상태를 볼 수 없음", tone: "danger" },
  RECOVERY_PENDING: { label: "회복 확인 필요", tone: "danger" },
  ESCALATED_119: { label: "119 전환", tone: "danger" },
  LYING_CHECK: { label: "누움 확인 요청", tone: "warning" },
  DEVICE_OFFLINE: { label: "기기 끊김", tone: "warning" },
  TOO_DARK: { label: "너무 어두움", tone: "gray" },
  VISIT_FLAG: { label: "안부확인 알림", tone: "warning" },
  FALSE_CALL_WARNING: { label: "잘못된 자동 신고", tone: "gray" },
};

const KST_OFFSET_MS = 9 * 3600 * 1000;
const kstDay = (ms: number) => Math.floor((ms + KST_OFFSET_MS) / (24 * 3600 * 1000));

const SHORT_DATE = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" });

/** 최근 활동 시각: 오늘이면 시각만, 그 전이면 "12/18 15:20". 카드가 좁아 "활동"으로 줄이고 연도는 뺍니다(12/22 사용자 지적: 긴 날짜가 잘림). */
function lastMotionText(iso: string | null, nowMs: number): string {
  if (!iso) return "활동 기록 없음";
  const ms = Date.parse(iso);
  if (kstDay(ms) === kstDay(nowMs)) return `활동 ${formatKstTime(iso)}`;
  const [month, day] = SHORT_DATE.formatToParts(ms)
    .filter((part) => part.type === "month" || part.type === "day")
    .map((part) => part.value);
  return `활동 ${month}/${day} ${formatKstTime(iso)}`;
}

function deviceText(devices: DashboardItem["devices"]): string {
  if (devices.total === 0) return "기기 없음";
  return devices.offline > 0 ? `기기 ${devices.total}대 · 끊김 ${devices.offline}` : `기기 ${devices.total}대 정상`;
}

/**
 * SW-010 사회복지사 모니터링 대시보드(명세 04 F-MON-01, 05장 SW-010). PC 전용 배치 화면입니다.
 * 요약 줄 → 진행 중·대응 중 사건 카드(CW-010과 같은 카드, 가로) → 이름 검색·상태 거르기 → 대상자 카드 그리드(위험 → 주의 → 정상).
 * 상태 색은 서버가 계산하고(06장 8-4), 사건이 생기거나 바뀌면(`INCIDENT_UPDATED`) 새로 고침 없이 다시 받아 카드가 맨 위로 올라옵니다.
 * 상세 주소는 이 화면에 오지 않습니다(이슈 #161 하지 말 것).
 */
export function MonitoringDashboard() {
  const navigate = useNavigate();
  const dashboard = useDashboard();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DashboardFilter>("ALL");
  const items = useMemo(() => dashboard.data?.items ?? [], [dashboard.data]);
  const cards = useMemo(() => visibleCards(items, { query, filter }), [items, query, filter]);
  const summary = dashboard.data?.summary;
  const nowMs = Date.now();

  return (
    <AppShell title="대시보드" wide>
      <AlertSettingsBanner />

      {summary ? (
        <section className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="요약">
          <StatTile as={Link} to={incidentListPath(ROUTES.incidents, { status: "ACTIVE" })} label="진행 중 사건" count={summary.activeIncidents} />
          <StatTile as={Link} to={incidentListPath(ROUTES.incidents, { status: "ACTIVE", type: "LYING_LONG" })} label="확인 요청" count={summary.lyingChecks} />
          <StatTile as={Link} to={ROUTES.socialWorkerReports} label="검토 대기 보고서" count={summary.pendingReports} />
          <StatTile as="button" type="button" onClick={() => setFilter("DEVICE_OFFLINE")} label="끊긴 기기" count={summary.offlineDevices} unit="대" />
        </section>
      ) : null}

      {/* 보고서 질문은 오른쪽 아래 질문 버튼으로 엽니다. 홈 입력칸은 세 역할 모두 뺐습니다(12/21 사용자 결정, 명세 05장 SW-010 4번과 다름). */}

      <HomeIncidentCards layout="row" />

      <section className="flex flex-col gap-3" aria-labelledby="sw-dashboard-recipients">
        {/* 목록 제목 줄: 왼쪽 제목·인원, 오른쪽 대상자 관리(명세 05장 SW-010 5번, SW-050, #485). 검색·필터 줄 아래 따로 두던 버튼을 제목 줄로 올렸습니다(12/22 사용자 지적). */}
        <div className="flex items-center justify-between gap-3">
          <h2 id="sw-dashboard-recipients" className="cn-card-title m-0">
            대상자 {items.length}명
          </h2>
          <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => navigate(ROUTES.socialWorkerRecipients)}>
            대상자 관리
          </Button>
        </div>
        <div className="cn-dash-filters grid gap-3 md:grid-cols-2 md:items-start">
          <TextInput label="이름 검색" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="이름 일부" size="medium" />
          <ChoiceChips label="상태" options={DASHBOARD_FILTER_OPTIONS} value={filter} onChange={setFilter} />
        </div>

        {dashboard.isPending ? (
          <ListState state="loading" />
        ) : dashboard.isError && !dashboard.data ? (
          isForbidden(dashboard.error) ? (
            <ForbiddenNotice onHome={() => navigate(ROUTES.socialWorkerHome)} />
          ) : (
            <ListState state="error" onRetry={() => void dashboard.refetch()} />
          )
        ) : items.length === 0 ? (
          <ListState state="empty" emptyMessage="배정된 대상자가 없습니다" />
        ) : cards.length === 0 ? (
          <ListState
            state="empty"
            emptyMessage="조건에 맞는 대상자가 없습니다."
            emptyAction={
              <Button
                variant="secondary"
                size="medium"
                onClick={() => {
                  setQuery("");
                  setFilter("ALL");
                }}
              >
                검색·거르기 지우기
              </Button>
            }
          />
        ) : (
          <CardGrid label="대상자 카드">
            {cards.map((item) => {
              const incident = item.activeIncident;
              // 진행 중 사건이 119로 넘어갔으면 칩 대신 사건 버튼 글자에 붙입니다(12/22: 빨간 표시가 겹침).
              const escalated = Boolean(incident) && item.badges.includes("ESCALATED_119");
              const badges = item.badges.filter(
                (badge): badge is Exclude<DashboardBadge, "INCIDENT_ACTIVE"> => badge !== "INCIDENT_ACTIVE" && !(escalated && badge === "ESCALATED_119"),
              );
              return (
                <li key={item.id}>
                  <StatusCard
                    as={Link}
                    to={ROUTES.recipient(item.id)}
                    aria-label={`${item.name} 대상자 상세`}
                    level={item.level}
                    name={item.name}
                    badges={
                      badges.length > 0
                        ? badges.map((badge) => (
                            <Badge key={badge} tone={BADGE[badge].tone}>
                              {BADGE[badge].label}
                            </Badge>
                          ))
                        : undefined
                    }
                    // 이름·상태, 활동, 안부확인, 배지(없으면 기기 상태). 활동과 안부확인을 한 줄에 두면 카드 폭에서 잘려 두 줄로 나눴습니다(12/22).
                    lines={[
                      lastMotionText(item.lastMotionAt, nowMs),
                      item.hasVisitLogToday ? "안부확인 완료" : "안부확인 없음",
                      ...(badges.length > 0 ? [] : [deviceText(item.devices)]),
                    ]}
                    action={
                      incident ? (
                        <Button
                          size="small"
                          variant={incident.type === "LYING_LONG" ? "secondary" : "danger"}
                          block
                          onClick={() => navigate(ROUTES.incident(incident.id))}
                          aria-label={`${item.name} 님 ${TYPE_LABEL[incident.type]}${escalated ? " 119 전환" : ""} 사건 보기`}
                        >
                          {TYPE_LABEL[incident.type]}
                          {escalated ? " · 119 전환" : ""}
                        </Button>
                      ) : undefined
                    }
                  />
                </li>
              );
            })}
          </CardGrid>
        )}
      </section>
    </AppShell>
  );
}
