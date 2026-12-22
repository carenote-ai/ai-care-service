import { Badge, Button, Card, Checkbox, ForbiddenNotice, formatKstDate, formatKstDateTime, InfoRows, ListState, StatGrid, type BadgeTone } from "@ai-care/ui";
import type { AdminOverviewResponse, CareGroup, RecipientStatus, UserStatus } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiError, isForbidden, type RecipientListItem } from "../../api/index.js";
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

/** "진행 중인 사건"·"마감이 지난 사건"이 세는 범위. 위 상태별 수(오늘 감지한 사건)와 기준이 달라 함께 적습니다. */
export const IN_PROGRESS_NOTE =
  "진행 중인 사건은 감지한 날과 상관없이 아직 끝나지 않은 사건입니다(1차·2차 알림 중, 복구 확인 중, 119 전환 뒤 끝내기 전). 마감이 지난 사건에는 119로 전환된 사건을 넣지 않습니다.";

const count = (value: number, unit: string) => `${value}${unit}`;

/** 큐 속성을 읽지 못하면 서버가 `null`을 줍니다. 0건과 구분해 "확인 불가"로 보입니다(인프라 읽기 권한 확인 전). */
const queueText = (value: number | null) => (value === null ? "확인 불가" : count(value, "건"));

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

  const loadOverview = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", data: await api.getAdminOverview({ includeTest }) });
    } catch (error) {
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
    <>
      <h1 className="text-big font-bold text-fg-strong">개요</h1>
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
      <Checkbox
        label="테스트 사건 포함"
        description="사건 수치(오늘의 사건, 진행 중, 이어 간, 마감이 지난)에만 적용됩니다. 기본은 테스트 사건을 뺀 값입니다."
        checked={includeTest}
        onChange={(event) => setIncludeTest(event.target.checked)}
      />
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="개요를 불러오지 못했습니다." onRetry={() => void loadOverview()} /> : null}
      {load.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadOverview()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
      {data ? (
        <>
          <Card title="오늘의 사건" titleAs="h2">
            <p className="text-meta text-fg-subtle">
              {formatKstDateTime(data.today.from)} 이후 감지한 사건 {data.includeTest ? "(테스트 사건 포함)" : "(테스트 사건 제외)"}
            </p>
            <StatGrid
              label="오늘의 사건 수"
              items={[
                { label: "전체", value: count(data.incidents.total, "건") },
                { label: "1차 알림 중", value: count(data.incidents.byStatus.NOTIFYING_1ST, "건") },
                { label: "2차 알림 중", value: count(data.incidents.byStatus.NOTIFYING_2ND, "건") },
                { label: "복구 확인 중", value: count(data.incidents.byStatus.RECOVERY_PENDING, "건") },
                { label: "119 전환", value: count(data.incidents.byStatus.ESCALATED_119, "건") },
                { label: "종료", value: count(data.incidents.byStatus.RESOLVED, "건") },
                { label: "해제", value: count(data.incidents.byStatus.DISMISSED, "건") },
                { label: "복구 뒤 이어 간 사건", value: count(data.incidents.resumedCount, "건") },
              ]}
            />
            {/* 위 상태별 수는 오늘 감지한 사건만, 서버의 `inProgress`는 감지한 날과 상관없이 끝나지 않은 사건을 셉니다(공통 약속 `AdminOverviewResponse.incidents.inProgress`). 두 수가 달라 보여 세는 기준을 적습니다(이슈 1065, 1129). */}
            <p className="text-meta text-fg-subtle">{IN_PROGRESS_NOTE}</p>
            <StatGrid
              label="지금 진행 중인 사건"
              items={[
                { label: "진행 중인 사건", value: count(data.incidents.inProgress, "건") },
                { label: "마감이 지난 사건", value: count(data.incidents.overdueCount, "건") },
              ]}
            />
          </Card>
          <Card title="기기와 알림" titleAs="h2">
            <StatGrid
              label="기기와 알림 수치"
              items={[
                { label: "온라인 기기", value: count(data.devices.online, "대") },
                { label: "끊긴 기기", value: count(data.devices.offline, "대") },
                { label: "푸시 발송 실패(오늘 사건)", value: count(data.failedPushCount, "건") },
                { label: "큐에 남은 작업", value: queueText(data.queueBacklogCount) },
              ]}
            />
          </Card>
          <Card title="사람" titleAs="h2">
            <StatGrid
              label="가입과 담당자 수치"
              items={[
                { label: "승인 대기 가입", value: count(data.pendingSignupCount, "건") },
                { label: "수신 불가인 1·2차 담당자", value: count(data.assignees.unreachableCount, "명") },
                { label: "오래 접속하지 않은 1·2차 담당자", value: count(data.assignees.inactiveCount, "명") },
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
          <ForbiddenNotice onHome={() => void loadFirst()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice>
        ) : null}
        {list.kind === "ready" && list.items.length === 0 ? <ListState state="empty" emptyMessage="등록된 대상자가 없습니다." /> : null}
        {list.kind === "ready" && list.items.length > 0 ? (
          <div className="flex flex-col gap-4">
            <table className="w-full text-left">
              <caption className="sr-only">대상자 목록</caption>
              <thead className="border-b border-border text-meta text-fg-subtle">
                <tr>
                  <th scope="col" className="py-2 pr-4">대상자 번호</th>
                  <th scope="col" className="py-2 pr-4">이름</th>
                  <th scope="col" className="py-2 pr-4">상태</th>
                  <th scope="col" className="py-2 pr-4">지역</th>
                  <th scope="col" className="py-2 pr-4">대상구분</th>
                  <th scope="col" className="py-2">서비스 시작일</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((r) => (
                  <tr key={r.id} className="border-b border-divider">
                    <td className="py-2 pr-4">{r.recipientCode}</td>
                    <td className="py-2 pr-4">{r.name}</td>
                    <td className="py-2 pr-4">
                      <Badge tone={RECIPIENT_STATUS[r.status].tone}>{RECIPIENT_STATUS[r.status].label}</Badge>
                    </td>
                    <td className="py-2 pr-4">{r.addressRegion}</td>
                    <td className="py-2 pr-4">{CARE_GROUP[r.careGroup]}</td>
                    {/* `serviceStartDate`는 날짜만(`YYYY-MM-DD`)이라 KST 자정으로 읽습니다. */}
                    <td className="py-2">{formatKstDate(`${r.serviceStartDate}T00:00:00+09:00`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.moreError ? <ListState state="error" errorMessage={list.moreError} onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
    </>
  );
}
