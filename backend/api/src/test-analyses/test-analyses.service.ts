import type { TestAnalysisAnswer, TestAnalysisOutcome, TestAnalysisRequest, TestAnalysisResponse } from "@ai-care/contracts";
import { appErrorOf, applyFallSensitivityPreset, type AppliedConfig } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "../auth/access.js";
import { readFallSensitivity } from "../devices/device-config.js";
import { judgeFrames, type JudgeRules } from "./fall-judge.js";

// 검증용 영상 분석 `POST /test-analyses` (명세 03 F-DET-09, 06장 3-13, 이슈 #195).
// 브라우저가 뽑은 좌표를 서버의 지금 감지 설정(관리자가 고른 낙상 감지 민감도 묶음 포함)으로 판정해 결과와 점수를 돌려줍니다.
// 사건·알림·119를 만들지 않고 좌표와 결과를 저장하지 않습니다. 좌표 기반 서버 판정은 보안 확인 전입니다(부록 B 67번, #308 S5).

export interface TestAnalysisDeps {
  db: NodePgDatabase<typeof schema>;
  /** 기동 때 읽은 설정. 묶음은 요청마다 DB에서 읽어 덮습니다. */
  applied: AppliedConfig;
}

export interface TestAnalysisService {
  analyze(user: AuthUser, request: TestAnalysisRequest): Promise<TestAnalysisResponse>;
}

/** 정답과 결과를 견줍니다. 정탐은 낙상을 낙상으로, 오탐은 일상 동작을 낙상으로 본 것입니다. */
export function outcomeOf(answer: TestAnalysisAnswer, isDetected: boolean): TestAnalysisOutcome {
  if (answer === "FALL") return isDetected ? "TRUE_POSITIVE" : "FALSE_NEGATIVE";
  return isDetected ? "FALSE_POSITIVE" : "TRUE_NEGATIVE";
}

/** 좌표를 판정합니다. 판정에 쓰는 설정은 호출하는 쪽이 정합니다. */
export function analyzeFrames(rules: JudgeRules, request: TestAnalysisRequest): TestAnalysisResponse {
  const detection = judgeFrames(
    rules,
    request.frames.map((frame) => ({ landmarks: frame.lm, imageWidth: request.imageWidth, imageHeight: request.imageHeight, timestampMs: frame.t })),
  );
  const { features } = detection ?? {};
  return {
    result: detection ? "FALL_DETECTED" : "NOT_DETECTED",
    outcome: outcomeOf(request.answer, detection !== null),
    score: detection?.score ?? null,
    // 응답은 계약에 있는 칸만 골라 담습니다(허용 목록).
    features: features ? { hipDropSpeed: features.hipDropSpeed, torsoAngleChangeDeg: features.torsoAngleChangeDeg, torsoAngleChangeSec: features.torsoAngleChangeSec, boxRatioFlipped: features.boxRatioFlipped, stillSec: features.stillSec } : null,
    confirmedAtMs: detection?.confirmedAtMs ?? null,
    analyzedFrames: request.frames.length,
  };
}

export function createTestAnalysisService(deps: TestAnalysisDeps): TestAnalysisService {
  return {
    async analyze(user, request) {
      // 라우터의 역할 확인에 더해 서비스 계층에서도 확인합니다.
      if (user.role !== "ADMIN") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      const { preset } = await readFallSensitivity(deps.db, deps.applied.config);
      return analyzeFrames(applyFallSensitivityPreset(deps.applied.config, preset), request);
    },
  };
}
