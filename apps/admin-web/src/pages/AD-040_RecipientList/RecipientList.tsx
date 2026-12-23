import { Badge, Button, Card, ListState, TextInput } from "@ai-care/ui";
import type { AgencyListItem, RecipientListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { generatePath, Link } from "react-router-dom";
import { isForbidden } from "../../api/index.js";
import { Forbidden } from "../../components/Forbidden.js";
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
    <div className="cn-admin-page">
      {/* "등록" 버튼은 두지 않습니다. 대상자 등록은 사회복지사가 담당자 앱(care-app `SW-051`)에서 합니다(이슈 #485, 명세 부록 B 352번). */}
      <div className="cn-admin-head">
        <h1>대상자 목록</h1>
      </div>
      <Card>
        <div className="cn-admin-filter">
          <TextInput label="검색" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="이름 또는 대상자 번호" />
          {list.kind === "ready" && list.nextCursor ? (
            <p className="text-meta text-fg-subtle">불러온 목록 안에서 찾습니다. 찾는 대상자가 없으면 아래 &apos;더 보기&apos;를 눌러 주세요.</p>
          ) : null}
        </div>
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage="대상자 목록을 불러오지 못했습니다." onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? <Forbidden onHome={() => void loadFirst()} /> : null}
        {list.kind === "ready" && list.items.length === 0 ? (
          <ListState state="empty" emptyMessage="등록된 대상자가 없습니다. 대상자 등록은 사회복지사가 담당자 앱에서 합니다." />
        ) : null}
        {list.kind === "ready" && list.items.length > 0 ? (
          <div className="flex flex-col gap-4">
            {shown.length === 0 ? <ListState state="empty" emptyMessage="찾는 대상자가 불러온 목록에 없습니다." /> : null}
            {shown.length > 0 ? (
              <div className="cn-admin-scroll">
                <table className="cn-admin-table">
                  <caption className="sr-only">대상자 목록</caption>
                  <thead>
                    <tr>
                      <th scope="col">대상자 번호</th>
                      <th scope="col">성명</th>
                      <th scope="col">기관</th>
                      <th scope="col">대상구분</th>
                      <th scope="col">상태</th>
                      <th scope="col">주소(읍·면·동)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr key={r.id}>
                        <td>{r.recipientCode}</td>
                        <td>
                          <Link className="cn-admin-link" to={generatePath(ROUTES.recipientDetail, { recipientId: r.id })}>
                            {r.name}
                          </Link>
                        </td>
                        <td>{agencyName.get(r.agencyId) ?? "-"}</td>
                        <td>{CARE_GROUP[r.careGroup]}</td>
                        <td>
                          <span className="flex gap-2">
                            <Badge tone={RECIPIENT_STATUS[r.status].tone}>{RECIPIENT_STATUS[r.status].label}</Badge>
                            {r.addressCheckRequiredAt ? <Badge tone="warning">주소 확인 필요</Badge> : null}
                          </span>
                        </td>
                        <td>{r.addressRegion}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" className="cn-act-gray" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
    </div>
  );
}
