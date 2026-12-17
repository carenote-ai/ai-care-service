import { createContext, useContext } from "react";

/** 사건 화면(`ST-020`)이 긴급 창(`ST-010`)에 부탁하는 일과 물어보는 것. 긴급 창이 없는 곳(보호자 아닌 역할, 시험)에서는 `null`입니다. */
export interface EmergencyControls {
  /** 이 기기가 알고 있는 진행 중 사건 ID(카드가 있는 사건) */
  activeIncidentIds: readonly string[];
  /** 긴급 창이 떠 있는지 */
  windowOpen: boolean;
  /** 긴급 창을 다시 엽니다("다른 사건 n건"을 눌렀을 때). */
  showWindow(): void;
}

export const EmergencyControlsContext = createContext<EmergencyControls | null>(null);

export function useEmergencyControls(): EmergencyControls | null {
  return useContext(EmergencyControlsContext);
}
