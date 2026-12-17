import { useEffect } from "react";
import { Navigate } from "react-router-dom";
import { usePhoneStatus, useRecipientPhoneSession } from "../../recipientPhone/RecipientPhoneProvider.js";
import { ROUTES } from "../../routes.js";

/**
 * RC-010 대상자 메인(명세 05장, 02 F-AUTH-11, 이슈 #169). 등록한 대상자 폰이 앱을 켜면 여는 화면이고 로그인을 묻지 않습니다.
 * 이 이슈는 화면의 자리와 연결 확인까지 합니다. 열 때마다 `GET /recipient-devices/me`로 등록이 살아 있는지 보고,
 * 관리자가 끊었으면(401 `DEVICE_TOKEN_REVOKED`) `RC-001`로 돌아갑니다. 도움 요청 버튼(3초 길게 누르기)·`RC-011`·`RC-020`은 #171입니다.
 * 이 화면에는 사건 목록·보고서·다른 대상자 정보가 없습니다(대상자 폰은 도움 요청과 본인 확인만, F-AUTH-11 6번).
 */
export function RecipientHome() {
  const phone = useRecipientPhoneSession();
  const status = usePhoneStatus();

  useEffect(() => {
    void phone.check();
  }, [phone]);

  if (status !== "registered") return <Navigate to={ROUTES.recipientRegister} replace />;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-page p-4 text-center text-fg">
      <h1 className="text-big font-bold text-fg-strong">돌봄노트</h1>
      <p>이 폰이 등록되었습니다.</p>
    </main>
  );
}
