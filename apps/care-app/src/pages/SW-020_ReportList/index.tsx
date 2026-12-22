import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, FilterBar, ForbiddenNotice, ListState, Modal, RowLink, Tabs, TextInput, formatKstDate } from "@ai-care/ui";
import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { ReportType } from "@ai-care/contracts";
import { isForbidden, type ReportBulkApprovalResponse, type ReportListItem } from "../../api/index.js";
import { AppShell } from "../../components/AppShell.js";
import { REPORT_TYPE_LABEL } from "../../features/reports/labels.js";
import { REPORT_TABS, useBulkApprove, useReportList, useReportRecipients, type ReportTabKey } from "../../features/reports/queries.js";
import { ROUTES } from "../../routes.js";
import { homeFor } from "../../session/destination.js";
import { useSession } from "../../session/SessionProvider.js";

/** 승인(`SW-033`으로 감)·반려한 뒤 보내는 안내. 승인은 목록 일괄 승인 뒤가 아니라 `SW-030`에서 승인하면 `SW-033`이 읽습니다. */
export interface ReportListLocationState {
  approved?: boolean;
  rejected?: boolean;
}

/** 일괄 승인에서 고를 수 있는 줄: 검토 대기 일일 리포트이고 이상 소견이 없어야 합니다(명세 05장 `SW-020`). */
const isSelectable = (item: ReportListItem) => item.status === "PENDING_REVIEW" && item.type === "DAILY" && !item.hasAnomaly;
/** 서버 일괄 승인 상한(contracts `ReportBulkApprovalRequest`) */
const BULK_MAX = 100;

const itemDate = (item: ReportListItem) => formatKstDate(item.reportDate ?? item.createdAt);
/** 줄에 보이는 날짜: 올해면 연도를 뺍니다("12월 21일"). 화면 읽기 이름(`itemDate`)에는 연도를 남깁니다. */
const itemDateShort = (item: ReportListItem) => {
  const full = itemDate(item);
  const thisYear = `${new Date().getFullYear()}년 `;
  return full.startsWith(thisYear) ? full.slice(thisYear.length) : full;
};

function ReportRow({ item, checked, onCheck }: { item: ReportListItem; checked: boolean; onCheck: ((checked: boolean) => void) | null }) {
  // onCheck가 null이면 고르는 칸을 그리지 않습니다(고르기 시작 전, 또는 고를 수 없는 줄).
  return (
    <li className="relative border-b border-divider last:border-b-0">
      {/* 고르는 칸은 줄 오른쪽 아래(날짜 줄 끝)에 띄웁니다. 앞에 칸을 비워 두면 줄 전체의 글이 들여쓰여 어색했습니다(12/22). */}
      {onCheck ? (
        <div className="cn-rowcheck">
          <Checkbox
            label={<span className="sr-only">{`${item.recipient.name} ${itemDate(item)} 고르기`}</span>}
            checked={checked}
            onChange={(e) => onCheck(e.target.checked)}
          />
        </div>
      ) : null}
      <RowLink
        as={Link}
        className="min-w-0 flex-1"
        to={item.status === "PENDING_REVIEW" ? ROUTES.socialWorkerReport(item.id) : `/reports/${item.id}`}
        title={item.recipient.name}
        chips={
          <>
            <Badge tone="gray">{REPORT_TYPE_LABEL[item.type]}</Badge>
            {item.hasAnomaly ? <Badge tone="danger">이상 소견</Badge> : null}
            {item.isAiGenerationFailed ? <Badge tone="danger">AI 생성 실패</Badge> : null}
            {item.isInputChanged ? <Badge tone="warning">입력이 바뀜</Badge> : null}
            {item.isTest ? <Badge tone="gray">테스트</Badge> : null}
          </>
        }
        meta={itemDateShort(item)}
      />
    </li>
  );
}

/** 일괄 승인 결과를 건별로 보입니다. */
function BulkResult({ results, names, onClose }: { results: ReportBulkApprovalResponse["results"] | null; names: Map<string, string>; onClose: () => void }) {
  return (
    <Modal open={results !== null} onClose={onClose} title="일괄 승인 결과" size="sm">
      <ul className="flex flex-col gap-2">
        {results?.map((result) => (
          <li key={result.reportId}>
            <strong>{names.get(result.reportId)}</strong> · {"error" in result ? `승인하지 못함: ${(result.error as { message: string }).message}` : "승인"}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/**
 * SW-020 보고서 목록(명세 05장, 04 F-RPT-04·05): 탭 4개, 거르기(종류·날짜·대상자), 일괄 승인.
 * 이상 소견 건이 위로 오는 순서는 서버가 정해 주고, 화면은 받은 순서를 그대로 보입니다.
 * 탭과 거르기는 주소에 둬서 상세에서 돌아와도 남습니다.
 */
export function ReportList() {
  const navigate = useNavigate();
  const { me } = useSession();
  const location = useLocation();
  const approved = (location.state as ReportListLocationState | null)?.approved === true;
  const [params, setParams] = useSearchParams();
  const tab: ReportTabKey = REPORT_TABS.find((t) => t.key === params.get("tab"))?.key ?? "pending";
  const filters = {
    tab,
    type: params.get("type") as ReportType | null,
    date: params.get("date"),
    recipientId: params.get("recipientId"),
  };
  const list = useReportList(filters);
  const recipients = useReportRecipients();
  const bulk = useBulkApprove();
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [result, setResult] = useState<{ results: ReportBulkApprovalResponse["results"]; names: Map<string, string> } | null>(null);
  const [confirming, setConfirming] = useState(false);
  // 일괄 승인 버튼은 늘 보이고, 처음 누르면 고를 수 있는 줄이 모두 골라지며 줄에 고르는 칸이 나타납니다(12/22 사용자 결정).
  const [selecting, setSelecting] = useState(false);
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const generatingCount = list.data?.pages[0]?.generatingCount ?? 0;
  // 목록에서 빠졌거나 고를 수 없게 된 줄은 고른 것에서도 뺍니다.
  const chosen = items.filter((item) => isSelectable(item) && selected.has(item.id)).slice(0, BULK_MAX);

  const selectable = items.filter(isSelectable);

  const cancelSelecting = () => {
    setSelecting(false);
    setSelected(new Map());
  };

  const startSelecting = () => {
    setSelecting(true);
    setSelected(new Map(selectable.slice(0, BULK_MAX).map((item) => [item.id, item.recipient.name])));
  };

  const setParam = (name: string, value: string | null) => {
    cancelSelecting();
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(name, value);
        else next.delete(name);
        return next;
      },
      { replace: true },
    );
  };

  const check = (item: ReportListItem, checked: boolean) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (checked) next.set(item.id, item.recipient.name);
      else next.delete(item.id);
      return next;
    });

  const approveChosen = () => {
    const names = new Map(chosen.map((item) => [item.id, `${item.recipient.name} ${itemDate(item)}`]));
    setConfirming(false);
    bulk.mutate(
      chosen.map((item) => item.id),
      {
        onSuccess: (data) => {
          cancelSelecting();
          setResult({ results: data.results, names });
        },
      },
    );
  };

  const typeFilter = { name: "종류", value: filters.type, options: (Object.entries(REPORT_TYPE_LABEL) as Array<[ReportType, string]>).map(([value, label]) => ({ value, label })) };
  const recipientFilter = {
    name: "대상자",
    value: filters.recipientId,
    options: (recipients.data ?? []).map((r) => ({ value: r.id, label: r.name })),
  };

  const content = list.isPending ? (
    <ListState state="loading" />
  ) : list.isError && !list.data ? (
    isForbidden(list.error) ? (
      <ForbiddenNotice onHome={() => navigate((me ? homeFor(me.role) : null) ?? ROUTES.start)} />
    ) : (
      <ListState state="error" onRetry={() => void list.refetch()} />
    )
  ) : (
    <div className="flex flex-col gap-3">
      {list.isError ? (
        <Alert tone="warning">
          최신 상태를 불러오지 못했습니다. 마지막으로 받은 목록을 보여 줍니다.
          <Button variant="secondary" size="small" onClick={() => void list.refetch()}>
            다시 시도
          </Button>
        </Alert>
      ) : null}
      {tab === "pending" && generatingCount > 0 ? <p className="text-meta text-fg-subtle">생성 중 {generatingCount}건</p> : null}
      {items.length === 0 ? (
        <ListState state="empty" emptyMessage={tab === "pending" ? "검토할 보고서가 없습니다." : "보고서가 없습니다."} />
      ) : (
        <Card title={`${REPORT_TABS.find((t) => t.key === tab)!.label} ${items.length}건`} titleAs="h2">
          <ul className="flex flex-col">
            {items.map((item) => (
              <ReportRow key={item.id} item={item} checked={selected.has(item.id)} onCheck={selecting && isSelectable(item) ? (checked) => check(item, checked) : null} />
            ))}
          </ul>
        </Card>
      )}
      {list.hasNextPage ? (
        <Button block variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? "불러오는 중입니다" : "더 보기"}
        </Button>
      ) : null}
      {tab === "pending" && selectable.length > 0 ? (
        selecting ? (
          <div className="flex gap-2">
            <Button variant="secondary" className="cn-act-gray" disabled={bulk.isPending} onClick={cancelSelecting}>
              선택 취소
            </Button>
            <Button className="flex-1" variant="primary" disabled={bulk.isPending || chosen.length === 0} onClick={() => setConfirming(true)}>
              {chosen.length}건 일괄 승인
            </Button>
          </div>
        ) : (
          <Button block variant="primary" onClick={startSelecting}>
            일괄 승인
          </Button>
        )
      ) : null}
    </div>
  );

  return (
    <AppShell title="보고서">
      {approved ? <Alert tone="success">승인했습니다.</Alert> : null}
      {(location.state as ReportListLocationState | null)?.rejected ? <Alert tone="success">반려했습니다.</Alert> : null}
      {bulk.isError ? <Alert tone="danger">일괄 승인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.</Alert> : null}
      <FilterBar filters={[typeFilter, recipientFilter]} onChange={(name, value) => setParam(name === "종류" ? "type" : "recipientId", value)} />
      <TextInput label="날짜" type="date" value={filters.date ?? ""} onChange={(e) => setParam("date", e.target.value || null)} />
      <Tabs
        label="보고서 상태"
        current={tab}
        onSelect={(key) => setParam("tab", key === "pending" ? null : key)}
        items={REPORT_TABS.map((t) => ({ key: t.key, label: t.label, content }))}
      />
      <ConfirmDialog
        open={confirming}
        title={`${chosen.length}건을 승인할까요?`}
        confirmLabel="승인하고 전달"
        onConfirm={approveChosen}
        onCancel={() => setConfirming(false)}
      >
        승인하면 건마다 바로 전달합니다. 받는 곳이 없는 건은 승인만 됩니다.
      </ConfirmDialog>
      <BulkResult results={result?.results ?? null} names={result?.names ?? new Map()} onClose={() => setResult(null)} />
    </AppShell>
  );
}
