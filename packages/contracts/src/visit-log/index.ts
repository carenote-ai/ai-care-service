// 안부확인 입력 항목 정의 (명세 4장 F-VLOG-01, 결정1126 3-6).
// 원래 `eval/schema/visit_log.schema.json`(0.1-draft)에 있던 것을 옮겼습니다. 선택지 값은 `eval/README.md`의 "선택지 값" 표와 같습니다.
// 웹 폼, PDF 추출 형식, 서버 검증, 보고서 템플릿이 모두 이 정의를 씁니다.
import { z } from "zod";
import { DateOnly } from "../common.js";

/** 입력 항목 정의의 버전. 저장하는 기록마다 이 값을 남깁니다. `addressConfirmed`를 더해 0.2-draft로 올렸습니다. */
export const VISIT_LOG_SCHEMA_VERSION = "0.2-draft";

export const ServiceType = z.enum(["VISIT", "PHONE"]);
export const Health = z.enum(["GOOD", "CAUTION", "ABNORMAL"]);
export const MealStatus = z.enum(["CONFIRMED", "SKIPPED", "UNKNOWN"]);
export const Medication = z.enum(["TAKEN", "MISSED", "NOT_APPLICABLE", "UNKNOWN"]);
export const Emotion = z.enum(["STABLE", "DEPRESSED_LONELY", "CRISIS_MENTION"]);
export const SpecialNote = z.enum(["NONE", "PRESENT"]);
export const FallRiskEnv = z.enum(["OK", "NEEDS_FIX"]);
export const FireHeating = z.enum(["OK", "ABNORMAL"]);
export const CameraStatus = z.enum(["OK", "MISALIGNED", "POWER_ISSUE"]);
export const CallResult = z.enum(["ANSWERED", "MISSED"]);
export const VoiceAbnormality = z.enum(["NONE", "SLURRED", "DELAYED", "OTHER"]);

/** 선택지 필드 → 값. `eval/README.md`와 같은지 테스트로 확인합니다. */
export const VISIT_LOG_CHOICES = {
  serviceType: ServiceType,
  health: Health,
  mealStatus: MealStatus,
  medication: Medication,
  emotion: Emotion,
  specialNote: SpecialNote,
  fallRiskEnv: FallRiskEnv,
  fireHeating: FireHeating,
  cameraStatus: CameraStatus,
  callResult: CallResult,
  voiceAbnormality: VoiceAbnormality,
} as const;

/** `HH:mm`. 초안처럼 형식을 묶지 않은 문자열도 PDF 추출에서 나올 수 있어 문자열로만 둡니다. */
const time = z.string().nullable();
const count = z.number().int().min(0).nullable();

/**
 * 입력 항목 정의 (0.2-draft). 빈 값은 필드를 빼지 않고 `null`입니다(규약 5-4).
 * 조건부 필수(“이상”이면 메모 필수, 전화면 수신 여부 필수 등)는 명세 4장 F-VLOG-01 표를 따르며 서버 검증에서 확인합니다.
 * PDF 추출 결과처럼 이름이 든 형식(`recipientCode`, `recipientName`, `careWorkerName`)은 초안과 같이 둡니다.
 */
export const VisitLogFields = z.object({
  recipientCode: z.string(),
  recipientName: z.string(),
  careWorkerName: z.string(),
  visitDate: DateOnly,
  startTime: time,
  endTime: time,
  serviceType: ServiceType,
  health: Health.nullable(),
  mealStatus: MealStatus.nullable(),
  mealCount: count,
  medication: Medication.nullable(),
  emotion: Emotion.nullable(),
  specialNote: SpecialNote.nullable(),
  memo: z.string().max(300).nullable(),
  temperatureC: z.number().nullable(),
  systolicBp: count,
  diastolicBp: count,
  fallRiskEnv: FallRiskEnv.nullable(),
  fireHeating: FireHeating.nullable(),
  cameraStatus: CameraStatus.nullable(),
  callResult: CallResult.nullable(),
  missedCallCount: count,
  voiceAbnormality: VoiceAbnormality.nullable(),
  /** 주소 확인 "주소가 맞습니까" (부록 B 111번, 회의1202 43번). 필수 아님. 없던 옛 기록은 `null`로 읽습니다. */
  addressConfirmed: z.boolean().nullable().optional(),
});
export type VisitLogFields = z.infer<typeof VisitLogFields>;
