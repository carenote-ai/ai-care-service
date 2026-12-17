import { MetricsRegistry } from "./registry.js";

// 지표 목록 (명세 02 F-OPS-02, 이슈 #168). 이름은 이 파일 한 곳에만 둡니다.
// 프로세스(API·워커·DLQ 처리기)마다 기본 등록부가 하나이고, 각 서비스의 `/metrics`는 자기 프로세스의 값을 냅니다.
// 테스트 사건(`incidents.is_test`)에서 나온 값은 `test="true"` 라벨로 나눕니다. 사건과 무관한 값(일반 알림 등)은 `test="false"`입니다.
//
// 히스토그램 경계값은 측정 눈금이라 업무 기준값(`config/detection.yaml`)이 아니어서 여기에 둡니다. 경계값을 설정 키로 옮길지는 PR 본문에 남깁니다.

export const metricsRegistry = new MetricsRegistry();

/** 요청 시간(초) 경계값: 5ms ~ 10초 */
const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;
/** 알림 지연(초) 경계값: 0.5초 ~ 2분 */
const NOTIFY_LATENCY_BUCKETS = [0.5, 1, 2, 3, 5, 10, 20, 30, 60, 120] as const;
/** LLM·챗봇 응답 시간(초) 경계값: 0.5초 ~ 2분 */
const LLM_DURATION_BUCKETS = [0.5, 1, 2, 5, 10, 20, 30, 60, 120] as const;

/** `true`/`false` 라벨 값 */
export function testLabel(
  isTest: boolean | null | undefined,
): "true" | "false" {
  return isTest === true ? "true" : "false";
}

// ── 필수 지표 (인프라 2장, 3.18) ──

export const httpRequestsTotal = metricsRegistry.counter({
  name: "http_requests_total",
  help: "처리한 HTTP 요청 수",
  labelNames: ["method", "route", "status_code"],
});

export const httpRequestDurationSeconds = metricsRegistry.histogram({
  name: "http_request_duration_seconds",
  help: "HTTP 요청 처리 시간(초)",
  labelNames: ["method", "route", "status_code"],
  buckets: HTTP_DURATION_BUCKETS,
});

export const wsActiveConnections = metricsRegistry.gauge({
  name: "ws_active_connections",
  help: "열려 있는 WebSocket 연결 수(사용자·기기, 인증 전 연결 포함)",
});

export const reportJobsPending = metricsRegistry.gauge({
  name: "report_jobs_pending",
  help: "보고서 큐에서 대기 중인 작업 수(SQS 대략값)",
});

// ── 서비스 지표 (인프라 3.15) — 워커·API가 일어날 때 셈 ──

export const firstNotifyLatencySeconds = metricsRegistry.histogram({
  name: "first_notify_latency_seconds",
  help: "감지 이벤트 전송부터 1차 담당자 알림을 발송기가 받기까지(초)",
  labelNames: ["test"],
  buckets: NOTIFY_LATENCY_BUCKETS,
});

export const llmRequestDurationSeconds = metricsRegistry.histogram({
  name: "llm_request_duration_seconds",
  help: "LLM 호출 시간(초). result는 success 또는 실패 종류",
  labelNames: ["task", "result"],
  buckets: LLM_DURATION_BUCKETS,
});

export const llmRequestFailuresTotal = metricsRegistry.counter({
  name: "llm_request_failures_total",
  help: "실패한 LLM 호출 수",
  labelNames: ["task", "kind"],
});

export const recheckFramesRejectedTotal = metricsRegistry.counter({
  name: "recheck_frames_rejected_total",
  help: "재확인 좌표를 받지 않은 수(거부 사유별)",
  labelNames: ["reason", "test"],
});

// 보고서 질문(챗봇, 08 F-CHAT-03 9번). 질문·답 원문은 라벨에 넣지 않습니다.
export const chatAnswerDurationSeconds = metricsRegistry.histogram({
  name: "chat_answer_duration_seconds",
  help: "보고서 질문 응답 시간(초)",
  labelNames: ["answer_type"],
  buckets: LLM_DURATION_BUCKETS,
});

export const chatAnswersTotal = metricsRegistry.counter({
  name: "chat_answers_total",
  help: "보고서 질문 응답 수(답 종류별)",
  labelNames: ["answer_type"],
});

export const chatAnswerSources = metricsRegistry.histogram({
  name: "chat_answer_sources",
  help: "보고서 질문 응답에 붙은 출처 수",
  buckets: [0, 1, 2, 3, 5, 10],
});

export const chatRemovedSentencesTotal = metricsRegistry.counter({
  name: "chat_removed_sentences_total",
  help: "출력 검사로 지운 문장 수",
});

export const chatGuardrailBlockedTotal = metricsRegistry.counter({
  name: "chat_guardrail_blocked_total",
  help: "가드레일이 막은 수",
});

// ── 서비스 지표 — `/metrics`를 읽을 때 DB에서 셈(`db-collector.ts`) ──
// 사건·알림·조치·119 행은 지우지 않으므로 누적값입니다. 여러 API 복제본이 같은 값을 내므로 합치지 말고 `max`로 봅니다.

export const escalationStepNotifiedTotal = metricsRegistry.counter({
  name: "escalation_step_notified_total",
  help: "체인 단계 알림이 발송기에 닿은 사건 수(step=1·2)",
  labelNames: ["step", "test"],
});

export const incidentActionsTotal = metricsRegistry.counter({
  name: "incident_actions_total",
  help: "조치 기록 수(조치 유형별)",
  labelNames: ["action_type", "test"],
});

export const emergencyCallsTotal = metricsRegistry.counter({
  name: "emergency_calls_total",
  help: "119 신고 수. via=chain(체인 경유)·dlq(발송 실패로 DLQ 경유)·manual(담당자가 고름)",
  labelNames: ["trigger", "via", "test"],
});

export const pushSentTotal = metricsRegistry.counter({
  name: "push_sent_total",
  help: "발송기(FCM)가 받은 알림 수",
  labelNames: ["channel", "test"],
});

export const pushFailedTotal = metricsRegistry.counter({
  name: "push_failed_total",
  help: "발송에 끝내 실패한 알림 수",
  labelNames: ["channel", "test"],
});

export const pushDeliveredTotal = metricsRegistry.counter({
  name: "push_delivered_total",
  help: "앱이 도착을 알린 알림 수(도착률 = push_delivered_total / push_sent_total)",
  labelNames: ["channel", "test"],
});

export const pushDeliveryLatencySeconds = metricsRegistry.histogram({
  name: "push_delivery_latency_seconds",
  help: "발송(SENT)부터 도착(DELIVERED)까지(초)",
  labelNames: ["channel", "test"],
  buckets: NOTIFY_LATENCY_BUCKETS,
});

export const recheckResultsTotal = metricsRegistry.counter({
  name: "recheck_results_total",
  help: "재확인 결과 수(위험 지속·회복·판정 불가)",
  labelNames: ["result", "test"],
});

export const incidentMismatchTotal = metricsRegistry.counter({
  name: "incident_mismatch_total",
  help: "점수 불일치(MISMATCH) 사건 수",
  labelNames: ["test"],
});

export const emergencyCallHoldsTotal = metricsRegistry.counter({
  name: "emergency_call_holds_total",
  help: "119 보류에 들어간 사건 수(첫 보류 사유별)",
  labelNames: ["reason", "test"],
});

export const emergencyCallCapDeferredTotal = metricsRegistry.counter({
  name: "emergency_call_cap_deferred_total",
  help: "시스템 전체 상한으로 자동 신고를 미룬 사건 수",
  labelNames: ["test"],
});

/** 도착 지연 경계값. DB 수집기가 같은 값으로 세려고 내보냅니다. */
export const PUSH_DELIVERY_LATENCY_BUCKETS = NOTIFY_LATENCY_BUCKETS;
