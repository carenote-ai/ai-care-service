// 감지 설정 값의 숫자 범위. 감지 설정 응답(`devices`)과 낙상 감지 민감도 묶음(`settings`)이 같이 씁니다.
// `index.ts`에서 내보내지 않는 내부 도우미입니다. `devices`가 `settings`를 가져오므로 `settings`가 `devices`를 가져오면 순환이 생겨 따로 둡니다.
import { z } from "zod";

export const positiveInt = z.number().int().positive();
export const positiveNumber = z.number().positive();
/** 0~1 비율 */
export const unitRatio = z.number().min(0).max(1);
