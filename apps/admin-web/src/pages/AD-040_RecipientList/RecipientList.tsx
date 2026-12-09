import { Badge, Button, Card, ForbiddenNotice, ListState, TextInput } from "@ai-care/ui";
import type { AgencyListItem, RecipientListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { CARE_GROUP, RECIPIENT_STATUS } from "../../features/recipients/labels.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";

type ListLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: RecipientListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

/**
 * `AD-040` 대상자 목록(명세 05장 9, 이슈 #91 할 일 1). 목록 응답에는 상세 주소가 없고, 화면도 상세 주소를 보이지 않습니다.
 * 표의 열은 목록 API(`RecipientListItem`)가 주는 것만입니다. 명세의 "1·2차 담당자"·"기기 수" 열은 목록 응답에 없어 넣지 않았습니다(PR 본문).
 * 검색은 서버 검색 조건이 없어 불러온 줄 안에서 이름·대상자 번호로 찾습니다.
 */
export function RecipientList() {
  const { api } = useServices();
  const navigate = useNavigate();
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const [agencies, setAgencies] = useState<AgencyListItem[] | null>(null);
  const [query, setQuery] = useState("");

  const loadFirst = useCallback(async () => {
    setList({ kind: "loading" });
    try {
      const page = await api.listRecipients();
      setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch (error) {
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api]);

  useEffect(() => {
    void loadFirst();
    // 기관 이름은 보조 정보입니다. 못 받으면 기관 열만 "-"로 둡니다.
    api.listRecipientAgencies().then(setAgencies, () => setAgencies([]));
  }, [api, loadFirst]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const current = list;
    setList({ ...current, loadingMore: true, moreError: false });
    try {
      const page = await api.listRecipients(current.nextCursor);
      setList({ kind: "ready", items: [...current.items, ...page.items], nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch {
      setList({ ...current, loadingMore: false, moreError: true });
    }
  }

  const agencyName = useMemo(() => new Map((agencies ?? []).map((a) => [a.id, a.name])), [agencies]);
  const keyword = query.trim();
  const shown = list.kind === "ready" ? list.items.filter((r) => keyword === "" || r.name.includes(keyword) || r.recipientCode.includes(keyword)) : [];

  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-big font-bold text-fg-strong">대상자 목록</h1>
        <Button size="medium" onClick={() => navigate(ROUTES.recipientNew)}>
          등록
        </Button>
      </div>
      <Card title="대상자" titleAs="h2">
        <TextInput
          label="검색"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="이름 또는 대상자 번호"
          hint="불러온 목록 안에서 찾습니다. 찾는 대상자가 없으면 아래 '더 보기'를 눌러 주세요."
        />
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage="대상자 목록을 불러오지 못했습니다." onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadFirst()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {list.kind === "ready" && list.items.length === 0 ? (
          <ListState
            state="empty"
            emptyMessage="등록된 대상자가 없습니다."
            emptyAction={
              <Button size="medium" onClick={() => navigate(ROUTES.recipientNew)}>
                대상자 등록
              </Button>
            }
          />
        ) : null}
        {list.kind === "ready" && list.items.length > 0 ? (
          <div className="flex flex-col gap-4">
            {shown.length === 0 ? <ListState state="empty" emptyMessage="찾는 대상자가 불러온 목록에 없습니다." /> : null}
            {shown.length > 0 ? (
              <table className="w-full text-left">
                <caption className="sr-only">대상자 목록</caption>
                <thead className="border-b border-border text-meta text-fg-subtle">
                  <tr>
                    <th scope="col" className="py-2 pr-4">대상자 번호</th>
                    <th scope="col" className="py-2 pr-4">성명</th>
                    <th scope="col" className="py-2 pr-4">기관</th>
                    <th scope="col" className="py-2 pr-4">대상구분</th>
                    <th scope="col" className="py-2 pr-4">상태</th>
                    <th scope="col" className="py-2">주소(읍·면·동)</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.id} className="border-b border-divider">
                      <td className="py-2 pr-4">{r.recipientCode}</td>
                      <td className="py-2 pr-4">
                        <Link className="font-bold text-fg-primary" to={generatePath(ROUTES.recipientDetail, { recipientId: r.id })}>
                          {r.name}
                        </Link>
                      </td>
                      <td className="py-2 pr-4">{agencyName.get(r.agencyId) ?? "-"}</td>
                      <td className="py-2 pr-4">{CARE_GROUP[r.careGroup]}</td>
                      <td className="py-2 pr-4">
                        <span className="flex flex-wrap gap-2">
                          <Badge tone={RECIPIENT_STATUS[r.status].tone}>{RECIPIENT_STATUS[r.status].label}</Badge>
                          {r.addressCheckRequiredAt ? <Badge tone="warning">주소 확인 필요</Badge> : null}
                        </span>
                      </td>
                      <td className="py-2">{r.addressRegion}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={() => void loadMore()} /> : null}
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
