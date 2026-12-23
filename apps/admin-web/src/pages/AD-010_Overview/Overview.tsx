import { Badge, Button, Card, formatKstDate, formatKstDateTime, InfoRows, ListState, StatGrid, StatTile, type BadgeTone } from "@ai-care/ui";
import type { AdminOverviewResponse, CareGroup, RecipientStatus, UserStatus } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError, isForbidden, type RecipientListItem } from "../../api/index.js";
import { Forbidden } from "../../components/Forbidden.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

// 화면 문구는 명세 01장 4-4의 한국어 이름입니다.
const USER_STATUS: Partial<Record<UserStatus, string>> = { ACTIVE: "사용 중", SUSPENDED: "정지" };

const RECIPIENT_STATUS: Record<RecipientStatus, { label: string; tone: BadgeTone }> = {
  ACTIVE: { label: "운영 중", tone: "information" },
  PREPARING: { label: "등록 중", tone: "warning" },
  INACTIVE: { label: "중지", tone: "gray" },
};
const CARE_GROUP: Record<CareGroup, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };

type ListLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "forbidden" }
  | { kind: "ready"; items: RecipientListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: string | null };

function listErrorMessage(error: unknown): string {
  // 운영(`NODE_ENV=production`)에서 `_enc` 암호화 키(KMS)가 없으면 API가 대상자 경로를 열지 않아 404입니다(backend/api/src/main.ts).
  if (error instanceof ApiError && error.status === 404) return "대상자 API가 열려 있지 않습니다. 서버의 암호화 키 설정을 확인해 주세요.";
  return "대상자 목록을 불러오지 못했습니다.";
}

type Load = { kind: "loading" } | { kind: "error" } | { kind: "forbidden" } | { kind: "ready"; data: AdminOverviewResponse };

/** "진행 중인 사건"·"마감이 지난 사건"이 세는 범위. 아래 상태별 수(오늘 감지한 사건)와 기준이 달라 함께 적습니다. */
export const IN_PROGRESS_NOTE =
  "진행 중인 사건은 감지한 날과 상관없이 아직 끝나지 않은 사건입니다(1차·2차 알림 중, 복구 확인 중, 119 전환 뒤 끝내기 전). 마감이 지난 사건에는 119로 전환된 사건을 넣지 않습니다.";

/** 숫자 칸 값. 0은 옅게 해서 0이 아닌 숫자가 먼저 보이게 합니다. */
const stat = (label: string, value: number, unit: string) => ({ label, value: value === 0 ? <span className="cn-zero">0</span> : value, unit });

/** 누르면 그 목록으로 가는 숫자 타일 */
function LinkTile({ to, label, count, unit = "건" }: { to: string; label: string; count: number; unit?: string }) {
  return <StatTile as={Link} to={to} label={label} count={count} unit={unit} className={count === 0 ? "zero" : ""} />;
}

/** 큐 속성을 읽지 못하면 서버가 `null`을 줍니다. 0건과 구분해 "확인 불가"로 보입니다(인프라 읽기 권한 확인 전). */
const queueStat = (label: string, value: number | null) => (value === null ? { label, value: "확인 불가" } : stat(label, value, "건"));

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

/**
 * `AD-010` 개요(명세 02 F-ADM-01, 이슈 #191). 아래 대상자 목록은 #84가 둔 것을 그대로 남겼습니다(운영 연결 확인용). 오늘의 운영 숫자를 한 화면에서 봅니다. 읽기만 하고 조치·재배정은 없습니다.
 * 사건 수치는 기본으로 테스트 사건을 뺀 값이고, 체크하면 테스트 사건을 포함한 값으로 바뀝니다. 대상자 개인정보는 서버가 숫자만 줍니다.
 */
export function Overview() {
  const { me } = useSession();
  const { api } = useServices();
  const [includeTest, setIncludeTest] = useState(false);
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  // 테스트 포함을 바꾸면 숫자 자리를 비우지 않고 새 값이 오면 바꿉니다. 늦게 온 앞 요청의 값은 버립니다.
  const latest = useRef(0);
  const loadOverview = useCallback(async () => {
    const request = ++latest.current;
    setLoad((current) => (current.kind === "ready" ? current : { kind: "loading" }));
    try {
      const overview = await api.getAdminOverview({ includeTest });
      if (request === latest.current) setLoad({ kind: "ready", data: overview });
    } catch (error) {
      if (request !== latest.current) return;
      setLoad(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api, includeTest]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const loadFirst = useCallback(async () => {
    setList({ kind: "loading" });
    try {
      const page = await api.listRecipients();
      setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: null });
    } catch (error) {
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error", message: listErrorMessage(error) });
    }
  }, [api]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const current = list;
    setList({ ...current, loadingMore: true, moreError: null });
    try {
      const page = await api.listRecipients(current.nextCursor);
      setList({ kind: "ready", items: [...current.items, ...page.items], nextCursor: page.nextCursor, loadingMore: false, moreError: null });
    } catch (error) {
      setList({ ...current, loadingMore: false, moreError: listErrorMessage(error) });
    }
  }

  const data = load.kind === "ready" ? load.data : null;
  const restart = data?.lastRestartResult ?? null;
  const batch = data?.dailyReportBatch ?? null;

  return (
    <div className="cn-admin-page">
      <div className="cn-admin-head">
        <h1>개요</h1>
        <Button variant="secondary" size="small" className="cn-act-gray cn-admin-toggle" aria-pressed={includeTest} onClick={() => setIncludeTest((on) => !on)}>
          테스트 사건 포함
        </Button>
      </div>
      {load.kind === "loading" ? (
        <Card>
          <ListState state="loading" />
        </Card>
      ) : null}
      {load.kind === "error" ? (
        <Card>
          <ListState state="error" errorMessage="개요를 불러오지 못했습니다." onRetry={() => void loadOverview()} />
        </Card>
      ) : null}
      {load.kind === "forbidden" ? <Forbidden onHome={() => void loadOverview()} /> : null}
      {data ? (
        <>
          {/* 지금 챙길 것: 누르면 그 목록으로 갑니다. */}
          <nav aria-label="지금 확인할 것" className="cn-admin-tiles">
            <LinkTile to={ROUTES.incidents} label="진행 중인 사건" count={data.incidents.inProgress} />
            <LinkTile to={ROUTES.incidents} label="마감이 지난 사건" count={data.incidents.overdueCount} />
            <LinkTile to={ROUTES.signupApprovals} label="승인 대기 가입" count={data.pendingSignupCount} />
            <LinkTile to={ROUTES.devices} label="끊긴 기기" count={data.devices.offline} unit="대" />
            <LinkTile to={ROUTES.deliveryFailures} label="오늘 푸시 발송 실패" count={data.failedPushCount} />
          </nav>
          {/* 아래 상태별 수는 오늘 감지한 사건만, 서버의 `inProgress`는 감지한 날과 상관없이 끝나지 않은 사건을 셉니다(공통 약속 `AdminOverviewResponse.incidents.inProgress`). 두 수가 달라 보여 세는 기준을 적습니다(이슈 1065, 1129). */}
          <p className="text-meta text-fg-subtle">{IN_PROGRESS_NOTE}</p>
          <Card
            title="오늘의 사건"
            titleAs="h2"
            className="cn-stats-line"
            aside={`${formatKstDateTime(data.today.from)} 이후 감지 · ${data.includeTest ? "테스트 사건 포함" : "테스트 사건 제외"}`}
          >
            <StatGrid
              label="오늘의 사건 수"
              items={[
                stat("전체", data.incidents.total, "건"),
                stat("1차 알림 중", data.incidents.byStatus.NOTIFYING_1ST, "건"),
                stat("2차 알림 중", data.incidents.byStatus.NOTIFYING_2ND, "건"),
                stat("복구 확인 중", data.incidents.byStatus.RECOVERY_PENDING, "건"),
                stat("119 전환", data.incidents.byStatus.ESCALATED_119, "건"),
                stat("종료", data.incidents.byStatus.RESOLVED, "건"),
                stat("해제", data.incidents.byStatus.DISMISSED, "건"),
                stat("복구 뒤 이어 간 사건", data.incidents.resumedCount, "건"),
              ]}
            />
          </Card>
          <Card title="기기와 담당자" titleAs="h2" className="cn-stats-line fit">
            <StatGrid
              label="기기와 담당자 수치"
              items={[
                stat("온라인 기기", data.devices.online, "대"),
                queueStat("큐에 남은 작업", data.queueBacklogCount),
                stat("수신 불가인 1·2차 담당자", data.assignees.unreachableCount, "명"),
                stat("오래 미접속 1·2차 담당자", data.assignees.inactiveCount, "명"),
              ]}
            />
          </Card>
          <Card title="정기 작업" titleAs="h2">
            <InfoRows
              label="정기 작업 결과"
              rows={[
                {
                  label: "일일 리포트 배치",
                  value: batch ? `${batch.targetDate}분 ${batch.created}/${batch.total}건${batch.ratio === null ? "" : ` (${percent(batch.ratio)})`}` : "기록 없음",
                },
                {
                  label: "재기동 후 처리 결과",
                  value: restart
                    ? `${formatKstDateTime(restart.at)} · 타이머 ${restart.republishedTimerCount}건 다시 발행, 사건 ${restart.resumedIncidentCount}건 이어 감, 보고서 작업 ${restart.createdReportJobCount}건 등록`
                    : "기록 없음",
                },
              ]}
            />
          </Card>
        </>
      ) : null}
      <Card title="대상자 목록" titleAs="h2">
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage={list.message} onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? (
          <Forbidden onHome={() => void loadFirst()} />
        ) : null}
        {list.kind === "ready" && list.items.length === 0 ? <ListState state="empty" emptyMessage="등록된 대상자가 없습니다." /> : null}
        {list.kind === "ready" && list.items.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div className="cn-admin-scroll">
              <table className="cn-admin-table">
                <caption className="sr-only">대상자 목록</caption>
                <thead>
                  <tr>
                    <th scope="col">대상자 번호</th>
                    <th scope="col">이름</th>
                    <th scope="col">상태</th>
                    <th scope="col">지역</th>
                    <th scope="col">대상구분</th>
                    <th scope="col">서비스 시작일</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((r) => (
                    <tr key={r.id}>
                      <td>{r.recipientCode}</td>
                      <td>{r.name}</td>
                      <td>
                        <Badge tone={RECIPIENT_STATUS[r.status].tone}>{RECIPIENT_STATUS[r.status].label}</Badge>
                      </td>
                      <td>{r.addressRegion}</td>
                      <td>{CARE_GROUP[r.careGroup]}</td>
                      {/* `serviceStartDate`는 날짜만(`YYYY-MM-DD`)이라 KST 자정으로 읽습니다. */}
                      <td>{formatKstDate(`${r.serviceStartDate}T00:00:00+09:00`)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {list.moreError ? <ListState state="error" errorMessage={list.moreError} onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
      <Card title="내 정보" titleAs="h2">
        <InfoRows
          label="내 정보"
          rows={[
            { label: "이름", value: me?.name ?? "-" },
            { label: "역할", value: me?.role === "ADMIN" ? "관리자" : "-" },
            { label: "계정 상태", value: me ? (USER_STATUS[me.status] ?? me.status) : "-" },
            { label: "소속 기관", value: me?.agencyName ?? "없음" },
          ]}
        />
      </Card>
    </div>
  );
}
