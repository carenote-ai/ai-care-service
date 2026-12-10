import type { MockFallScenario } from "@ai-care/contracts";

// `AD-060` "모의 낙상" 구역에서 보안 확인 전인 것을 한 곳에 모읍니다(명세 F-ADM-05 "권한", 05장 11, 부록 B 299번, 보안 인수인계 #24 12/10 댓글).
// 서버 쪽은 `backend/api/src/mock-falls/mock-falls.security.ts`입니다. 답이 오면 두 파일을 함께 고칩니다.
// - 2단계 확인·다른 관리자의 승인: 정하지 않아 확인 창(`ConfirmDialog`) 하나만 둡니다. 두 번째 확인을 더하기로 하면 `MockFallPanel.tsx`의 `confirm` 흐름을 이 파일의 값으로 바꿉니다.
// - 문구: 명세 05장 9·11의 문구 그대로입니다.

/** 버튼 옆 안내 문구 (05장 9 `AD-060`) */
export const MOCK_FALL_GUIDANCE =
  "모의 낙상도 실제 담당자에게 긴급 알림을 보내고, '누움 계속'인데 아무도 조치하지 않으면 Discord 119 신고 채널로 모의 119를 보냅니다. 사건은 테스트로 표시되고 통계와 일일 리포트에서 빠집니다.";

/** 확인 창 (05장 11 `AD-060`) */
export const MOCK_FALL_CONFIRM = {
  title: "모의 낙상 보내기",
  question: "실제 담당자에게 긴급 알림이 갑니다. 보내시겠습니까?",
  confirmLabel: "보내기",
} as const;

/** 각본 이름 (명세 1장 4-4). 기본은 "누움 계속"입니다. 각본 없는 선택지는 두지 않습니다. */
export const SCENARIO_LABEL: Record<MockFallScenario, string> = { LYING: "누움 계속", RECOVER: "회복" };
export const DEFAULT_SCENARIO: MockFallScenario = "LYING";
