import { Button } from "@ai-care/ui";

/** 자리 화면. 화면은 #84부터 `pages/`에 만듭니다. */
export function App() {
  return (
    <main className="flex min-h-screen flex-col items-start gap-4 bg-page-gray p-8 text-body text-fg">
      <h1 className="text-big font-bold text-fg-strong">돌봄노트 관리자</h1>
      <Button size="medium">로그인</Button>
    </main>
  );
}
