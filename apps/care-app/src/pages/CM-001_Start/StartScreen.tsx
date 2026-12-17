import { Button, ListState } from "@ai-care/ui";
import { useLocation } from "react-router-dom";
import { ConnectionFailed } from "../CM-090_ConnectionFailed/index.js";
import { useSession } from "../../session/SessionProvider.js";

/** 저장된 세션을 확인하는 동안 보이는 시작 화면(로고와 불러오는 중). 서버에 닿지 못하면 다시 시도를 보입니다. */
export function StartScreen() {
  const { status, retry } = useSession();
  const location = useLocation();
  // 긴급 알림을 눌러 들어왔는데 서버에 닿지 못하면 저장 목록으로 이름과 전화 걸기를 보여 줍니다(CM-090, F-OPS-07).
  const recipientId = (location.state as { recipientId?: unknown } | null)?.recipientId;
  // 알림을 누르면 담당자 사건 주소(`/incidents/:id`)로 옵니다. 이 사건 ID가 본 기록의 대상입니다.
  const incidentId = /^\/incidents\/([^/]+)$/.exec(location.pathname)?.[1];
  if (status === "unreachable" && typeof recipientId === "string") return <ConnectionFailed recipientId={recipientId} incidentId={incidentId} />;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-page p-4 text-fg">
      <h1 className="text-big font-bold text-fg-strong">돌봄노트</h1>
      {status === "unreachable" ? (
        <>
          <ListState state="error" errorMessage="서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요." />
          <Button onClick={retry}>다시 시도</Button>
        </>
      ) : (
        <ListState state="loading" />
      )}
    </main>
  );
}
