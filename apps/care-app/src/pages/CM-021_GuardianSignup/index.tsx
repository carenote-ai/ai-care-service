import type { GuardianSignupRequest } from "@ai-care/contracts";
import { AppFrame } from "@ai-care/ui";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { GuardianSignupForm } from "../../features/signup/GuardianSignupForm.js";
import { ROUTES } from "../../routes.js";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { StartScreen } from "../CM-001_Start/StartScreen.js";

/** 가입은 됐지만 바로 로그인하지 못했을 때 로그인 화면에 넘기는 안내 */
export const GUARDIAN_SIGNED_UP_NOTICE = "가입했습니다. 로그인해 주세요.";

/**
 * CM-021 보호자 가입 (명세 02 F-AUTH-03, 05장 CM-021, 이슈 #119).
 * 초대 코드가 유효하면 계정이 바로 `ACTIVE`이고 대상자와 연결됩니다. 같은 ID·비밀번호로 로그인해 보호자 홈(`GD-010`)으로 갑니다.
 * 연결될 어르신의 가린 이름 미리 보기는 넣지 않습니다(부록 B 133번, 사전 확인 API가 정해진 뒤).
 */
export function GuardianSignup() {
  const { api } = useServices();
  const { status, destination, login } = useSession();
  const navigate = useNavigate();
  const [step, setStep] = useState<1 | 2>(1);

  // 이미 로그인한 상태면(가입 직후 포함) 갈 곳으로 보냅니다.
  if (status === "authenticated" && destination) return <Navigate to={destination} replace />;
  if (status === "checking") return <StartScreen />;

  async function onSubmit(body: GuardianSignupRequest) {
    await api.auth.signupGuardian(body);
    const toLogin = () => navigate(ROUTES.login, { replace: true, state: { notice: GUARDIAN_SIGNED_UP_NOTICE } });
    try {
      const result = await login(body.loginId, body.password);
      if (result.kind === "blocked") toLogin();
    } catch {
      // 계정은 이미 생겼고 코드도 쓰였습니다. 폼으로 돌아가면 같은 코드를 다시 보내게 되므로 로그인 화면으로 갑니다.
      toLogin();
    }
  }

  return (
    <AppFrame title="보호자 가입" onBack={() => (step === 2 ? setStep(1) : navigate(ROUTES.login))}>
      <GuardianSignupForm step={step} onStep={setStep} onSubmit={onSubmit} />
    </AppFrame>
  );
}
