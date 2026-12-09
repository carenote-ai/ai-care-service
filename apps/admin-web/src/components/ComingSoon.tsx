import { Card, ListState } from "@ai-care/ui";

/**
 * 아직 연결하지 않은 관리자 화면의 공통 자리(`screens.tsx`의 `component: null`).
 * 화면 ID와 이름을 보여 줍니다.
 */
export function ComingSoon({ id, name }: { id: string; name: string }) {
  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">
        {id} {name} — 준비 중
      </h1>
      <Card title={name} titleAs="h2">
        <ListState state="empty" emptyMessage="이 화면은 아직 준비 중입니다." />
      </Card>
    </>
  );
}
