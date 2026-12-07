import { Button } from "@ai-care/ui";

/** 자리 화면. 화면은 #83부터 `pages/`에 만듭니다. */
export function App() {
  return (
    <main className="flex min-h-screen flex-col gap-4 bg-page p-4 text-body text-fg">
      <h1 className="text-title font-bold text-fg-strong">돌봄노트</h1>
      <Button>시작하기</Button>
    </main>
  );
}
