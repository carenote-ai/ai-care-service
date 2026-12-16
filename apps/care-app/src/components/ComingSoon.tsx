import { Alert, AppFrame, Button } from "@ai-care/ui";
import { useNavigate } from "react-router-dom";
import { ROUTES } from "../routes.js";
import { useSession } from "../session/SessionProvider.js";
import { AlertSettingsBanner } from "./AlertSettingsBanner.js";
import { AppShell } from "./AppShell.js";

export type ComingSoonProps = {
  /** 명세 05장의 화면 ID */
  screenId: string;
  title: string;
  /**
   * `menu`: 역할 메뉴가 붙은 화면 틀 (로그인한 화면)
   * `standalone`: 메뉴 없이 로그아웃 버튼만 (승인 대기·새 비밀번호 같이 홈에 들어가기 전 화면)
   * `public`: 로그인 전 화면. 로그인으로 돌아가는 버튼만
   */
  frame?: "menu" | "standalone" | "public";
};

/** 아직 만들지 않은 화면의 경로 자리. 그 화면을 만드는 이슈가 이 자리를 실제 화면으로 바꿉니다. */
export function ComingSoon({ screenId, title, frame = "menu" }: ComingSoonProps) {
  const navigate = useNavigate();
  const { logout } = useSession();
  const body = (
    <>
      {/* 사회복지사 홈(`SW-010`)은 아직 자리 화면이지만 담당자 홈의 알림 설정 경고는 남깁니다(#97). */}
      {screenId === "SW-010" ? <AlertSettingsBanner /> : null}
      <Alert tone="info" title="준비 중인 화면입니다">
        {screenId} {title}
      </Alert>
      {frame === "standalone" ? (
        <Button
          variant="secondary"
          block
          onClick={async () => {
            await logout();
            navigate(ROUTES.login, { replace: true });
          }}
        >
          로그아웃
        </Button>
      ) : null}
      {frame === "public" ? (
        <Button variant="secondary" block onClick={() => navigate(ROUTES.login)}>
          로그인으로
        </Button>
      ) : null}
    </>
  );
  if (frame === "menu") return <AppShell title={title}>{body}</AppShell>;
  return <AppFrame title={title}>{body}</AppFrame>;
}
