import { Badge, Button, Card, ForbiddenNotice, formatKstDate, InfoRows, ListState, type BadgeTone } from "@ai-care/ui";
import type { CareGroup, RecipientStatus, UserStatus } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiError, isForbidden, type RecipientListItem } from "../../api/index.js";
import { AdminLayout } from "../../components/AdminLayout.js";
import { useServices, useSession } from "../../session/SessionProvider.js";

// 화면 문구는 명세 01장 4-4의 한국어 이름입니다.
const RECIPIENT_STATUS: Record<RecipientStatus, { label: string; tone: BadgeTone }> = {
  ACTIVE: { label: "운영 중", tone: "information" },
  PREPARING: { label: "등록 중", tone: "warning" },
  INACTIVE: { label: "중지", tone: "gray" },
};
const CARE_GROUP: Record<CareGroup, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };
const USER_STATUS: Partial<Record<UserStatus, string>> = { ACTIVE: "사용 중", SUSPENDED: "정지" };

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

/**
 * `AD-010` 개요의 축소판(#84). 운영 도메인에서 배포·DB·인증이 붙었는지 확인하는 첫 화면입니다.
 * 명세의 숫자 카드(사건·기기·큐 등)는 아직 서버 API가 없어 넣지 않고, 이미 있는 `GET /users/me`와 `GET /recipients`만 보입니다.
 */
export function Overview() {
  const { me } = useSession();
  const { api } = useServices();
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

  return (
    <AdminLayout>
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
    </AdminLayout>
  );
}
