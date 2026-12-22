import { Alert, Button } from "@ai-care/ui";

/**
 * 403 안내(명세 01장 10, 05장 11). 돌봄 앱의 `ForbiddenNotice`는 큰 버튼을 상자 밖 가운데에 두어 PC 화면에서 따로 놀아,
 * 관리자 웹은 다른 안내 상자처럼 버튼을 상자 안 글 아래에 둡니다.
 */
export function Forbidden({ onHome }: { onHome: () => void }) {
  return (
    <Alert tone="warning" title="이 내용을 볼 수 없습니다">
      <p>관리자 권한이 바뀌었을 수 있습니다.</p>
      <Button variant="secondary" size="small" className="cn-act-gray" onClick={onHome}>
        홈으로
      </Button>
    </Alert>
  );
}
