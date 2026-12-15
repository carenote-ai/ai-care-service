import type { DetectionConfig, FallSensitivityPresetName, FallSensitivityPresetValues } from "./schema.js";

// 낙상 감지 민감도 묶음 합치기 (명세 01장 5 "낙상 감지 민감도 묶음", 02 F-ADM-04, 03 F-DET-03 4번, 부록 B 327번, #673).
// 감지 설정 값 = 파일 값(`common` + 현재 프로필)에서 일곱 키를 고른 묶음의 값으로 바꾼 값입니다. 프로필과 상관없이 묶음이 이깁니다.
// 일곱 키 밖의 값(예: `lying.torso_angle_deg`)은 바꾸지 않습니다.

/** 묶음이 덮는 키(설정 파일 이름). 시험과 화면 설명이 같은 목록을 씁니다. */
export const FALL_SENSITIVITY_KEYS = {
  fall: ["hip_drop_window_sec", "hip_drop_ratio", "torso_change_window_sec", "torso_change_deg", "still_after_lying_sec", "require_lying"],
  alert: ["still_confirm_sec"],
} as const satisfies { [S in keyof FallSensitivityPresetValues]: readonly (keyof FallSensitivityPresetValues[S])[] };

/** 고른 묶음의 값으로 일곱 키를 덮은 설정. 입력은 바꾸지 않고 새 객체를 돌려줍니다. */
export function applyFallSensitivityPreset(config: DetectionConfig, preset: FallSensitivityPresetName): DetectionConfig {
  const values = config.fall_sensitivity.presets[preset];
  return {
    ...config,
    fall: { ...config.fall, ...values.fall },
    alert: { ...config.alert, ...values.alert },
  };
}
