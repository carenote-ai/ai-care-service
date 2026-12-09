import { AppFrame, Button, ListState } from "@ai-care/ui";
import type { ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Login } from "./pages/AD-001_Login/Login.js";
import { Overview } from "./pages/AD-010_Overview/Overview.js";
import { ROUTES } from "./routes.js";
import { useSession } from "./session/SessionProvider.js";

/**
 * 보호 화면: 로그인 상태가 아니면 `AD-001`로 보냅니다(이슈 #84 할 일 3).
 * 로그인 뒤 원래 주소로 돌아오도록 `from`을 넘깁니다(명세 01장 10).
 */
function RequireAdmin({ children }: { children: ReactNode }) {
  const { status, retry } = useSession();
  const location = useLocation();
  if (status === "checking") {
    return (
      <AppFrame centered>
        <ListState state="loading" />
      </AppFrame>
    );
  }
  if (status === "unreachable") {
    return (
      <AppFrame centered>
        <ListState state="error" errorMessage="서버에 연결할 수 없습니다." onRetry={retry} />
      </AppFrame>
    );
  }
  if (status !== "authenticated") return <Navigate to={ROUTES.login} replace state={{ from: location }} />;
  return <>{children}</>;
}

function NotFound() {
  return (
    <AppFrame centered>
      <ListState state="empty" emptyMessage="없는 화면입니다." emptyAction={<Button onClick={() => window.location.assign(ROUTES.overview)}>개요로</Button>} />
    </AppFrame>
  );
}

export function App() {
  return (
    <Routes>
      <Route path={ROUTES.login} element={<Login />} />
      <Route
        path={ROUTES.overview}
        element={
          <RequireAdmin>
            <Overview />
          </RequireAdmin>
        }
      />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
