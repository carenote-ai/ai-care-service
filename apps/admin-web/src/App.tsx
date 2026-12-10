import { AppFrame, Button, ListState } from "@ai-care/ui";
import type { ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AdminLayout } from "./components/AdminLayout.js";
import { ComingSoon } from "./components/ComingSoon.js";
import { Login } from "./pages/AD-001_Login/Login.js";
import { ROUTES } from "./routes.js";
import { SCREENS, type ScreenDef } from "./screens.js";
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

/** 연결 표의 한 줄을 화면으로 보입니다. 컴포넌트가 없으면 공통 "준비 중" 화면입니다. */
function ScreenView({ screen }: { screen: ScreenDef }) {
  const Component = screen.component;
  return Component ? <Component /> : <ComingSoon id={screen.id} name={screen.name} />;
}

export function App() {
  return (
    <Routes>
      <Route path={ROUTES.login} element={<Login />} />
      {/* 보호 화면은 모두 이 레이아웃 경로 아래입니다. 화면은 `screens.tsx`의 연결 표에서 옵니다. */}
      <Route
        element={
          <RequireAdmin>
            <AdminLayout />
          </RequireAdmin>
        }
      >
        {SCREENS.flatMap((screen) =>
          [screen.path, ...(screen.morePaths ?? [])].map((path) => <Route key={path} path={path} element={<ScreenView screen={screen} />} />),
        )}
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
