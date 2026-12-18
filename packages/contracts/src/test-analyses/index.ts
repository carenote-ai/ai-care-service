// 검증용 영상 분석 API의 요청·응답 형식 (명세 03 F-DET-09, 06장 3-13, 이슈 #195). 관리자(AD)만 부릅니다.
// 브라우저가 MediaPipe로 뽑은 좌표와 정답(낙상·일상 동작)을 보내면 서버가 감지 앱과 같은 판정으로 결과와 점수를 돌려줍니다.
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// - 원본 영상은 보내지 않고 좌표만 보냅니다(`[제안]`). 서버는 좌표와 결과를 저장하지 않습니다.
// - 판정은 서버의 지금 감지 설정(관리자가 고른 낙상 감지 민감도 묶음 포함)으로 합니다. 사건·알림·119를 만들지 않습니다.
// - 좌표 기반 서버 판정은 명세 부록 B 67번(판정을 두 번 구현하지 않음)·보안 확인 12/9(#308 S5)와 어긋나 보안 확인 전입니다.
import { z } from "zod";
import { ClipLandmarks } from "../messages/skeleton.js";
import { FallFeatures } from "../messages/device-events.js";

/** 한 번에 보낼 수 있는 프레임 수의 상한(요청 크기를 막는 값). 설정 키가 아닌 계약의 형식 제한입니다. */
export const TEST_ANALYSIS_MAX_FRAMES = 3000;

/** 정답: 이 영상이 낙상인지 일상 동작인지 */
export const TestAnalysisAnswer = z.enum(["FALL", "DAILY"]);
export type TestAnalysisAnswer = z.infer<typeof TestAnalysisAnswer>;

/** 판정 결과: 낙상으로 확정했는지 */
export const TestAnalysisResult = z.enum(["FALL_DETECTED", "NOT_DETECTED"]);
export type TestAnalysisResult = z.infer<typeof TestAnalysisResult>;

/** 정답과 결과를 견준 값. 정탐 `TRUE_POSITIVE`(낙상을 낙상으로), 오탐 `FALSE_POSITIVE`(일상을 낙상으로), 미탐 `FALSE_NEGATIVE`, 정상 `TRUE_NEGATIVE` */
export const TestAnalysisOutcome = z.enum(["TRUE_POSITIVE", "FALSE_POSITIVE", "FALSE_NEGATIVE", "TRUE_NEGATIVE"]);
export type TestAnalysisOutcome = z.infer<typeof TestAnalysisOutcome>;

/** 프레임 하나. `t`는 영상 시작에서 지난 밀리초(앞 프레임보다 커야 합니다). 사람이 없으면 보내지 않고 건너뜁니다. */
export const TestAnalysisFrame = z.object({
  t: z.number().int().nonnegative(),
  lm: ClipLandmarks,
});
export type TestAnalysisFrame = z.infer<typeof TestAnalysisFrame>;

/**
 * `POST /test-analyses` 요청. `imageWidth`·`imageHeight`는 좌표를 뽑은 영상의 크기(가로세로 비율 계산용)입니다.
 * 프레임이 없거나 상한을 넘거나 `t`가 늘어나지 않으면 400 `VALIDATION_FAILED`입니다.
 */
export const TestAnalysisRequest = z
  .object({
    answer: TestAnalysisAnswer,
    imageWidth: z.number().int().positive(),
    imageHeight: z.number().int().positive(),
    frames: z.array(TestAnalysisFrame).min(1).max(TEST_ANALYSIS_MAX_FRAMES),
  })
  .refine((v) => v.frames.every((f, i) => i === 0 || f.t > (v.frames[i - 1] as TestAnalysisFrame).t), {
    message: "frames의 t는 앞 프레임보다 커야 합니다.",
    path: ["frames"],
  });
export type TestAnalysisRequest = z.infer<typeof TestAnalysisRequest>;

/**
 * `POST /test-analyses` 응답 `200`의 `data`. 낙상으로 확정하지 않았으면 `score`·`features`·`confirmedAtMs`는 `null`입니다.
 * `analyzedFrames`는 판정에 쓴 프레임 수입니다.
 */
export const TestAnalysisResponse = z.looseObject({
  result: TestAnalysisResult,
  outcome: TestAnalysisOutcome,
  score: z.number().nullable(),
  features: FallFeatures.nullable(),
  confirmedAtMs: z.number().int().nonnegative().nullable(),
  analyzedFrames: z.number().int().nonnegative(),
});
export type TestAnalysisResponse = z.infer<typeof TestAnalysisResponse>;
