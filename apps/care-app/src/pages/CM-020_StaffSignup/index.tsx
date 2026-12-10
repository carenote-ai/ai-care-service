import { AppFrame } from "@ai-care/ui";
import { Navigate, useNavigate } from "react-router-dom";
import { EMPTY_SIGNUP_FORM } from "../../features/signup/form.js";
import { SignupForm, type SignupSubmit } from "../../features/signup/SignupForm.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { StartScreen } from "../CM-001_Start/StartScreen.js";

/** 가입은 됐지만 바로 로그인하지 못했을 때 로그인 화면에 넘기는 안내 */
export const SIGNED_UP_NOTICE = "가입 신청을 받았습니다. 로그인하면 승인 상태를 볼 수 있습니다.";

/**
 * CM-020 담당자 가입 (명세 02 F-AUTH-01, 05장 CM-020).
 * 신청이 접수되면 같은 ID·비밀번호로 바로 로그인해 승인 대기 화면(`CM-030`)으로 갑니다. 승인 대기 계정은 로그인만 됩니다(F-AUTH-01 2번).
 */
export function StaffSignup() {
  const { api } = useServices();
  const { status, destination, login } = useSession();
  const navigate = useNavigate();

  // 이미 로그인한 상태면(가입 직후 포함) 갈 곳으로 보냅니다.
  if (status === "authenticated" && destination) return <Navigate to={destination} replace />;
  if (status === "checking") return <StartScreen />;

  async function onSubmit(submit: SignupSubmit) {
    if (submit.mode !== "signup") return;
    await api.auth.signup(submit.body);
    try {
      const result = await login(submit.loginId, submit.password);
      if (result.kind === "blocked") navigate(ROUTES.login, { replace: true, state: { notice: SIGNED_UP_NOTICE } });
    } catch {
      // 신청은 접수됐습니다. 로그인만 실패했으면 로그인 화면에서 다시 하게 합니다(같은 신청을 두 번 보내지 않도록 폼으로 돌아가지 않음).
      navigate(ROUTES.login, { replace: true, state: { notice: SIGNED_UP_NOTICE } });
    }
  }

  return (
    <AppFrame title="담당자 가입" onBack={() => navigate(ROUTES.login)}>
      <SignupForm mode="signup" initial={EMPTY_SIGNUP_FORM} submitLabel="가입 신청" busyLabel="신청 중" onSubmit={onSubmit} />
    </AppFrame>
  );
}
