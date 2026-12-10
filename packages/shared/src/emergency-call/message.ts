import { Mock119Message, type EmergencyCallTrigger } from "@ai-care/contracts";
import { kstDateKey, kstTimeLabel } from "../incident/kst.js";

// 모의 119(Discord 119 신고 채널)에 올리는 메시지 문구 (명세 F-ESC-07, 06장 8-7, 이슈 #104 할 일 6·7).
// 내용은 계약(`Mock119Message`)의 허용 목록 필드뿐입니다: 사건 번호, 접수 사유, 감지 시각, 재전송 횟수, `AD-061` 링크(정상 회복은 회복 판정 시각).
// 이름·주소·나이·성별·전화번호는 값이 들어갈 자리가 없고(strictObject), 신고 내용은 `emergency_calls.payload_enc`에만 둡니다. (보안 확인 전)
// 접수 메시지에는 신고 경로(접수 사유)와 실제로 확인한 상태만 적습니다. 재확인을 거치지 않은 경로에 "위험 지속"을 적지 않습니다(할 일 7).

/** Discord 메시지 본문 한도 */
export const DISCORD_CONTENT_MAX = 2000;

/** 접수 사유의 한글 문구. 값은 계약의 `EmergencyCallTrigger`입니다(명세 F-ESC-07 2번). */
export const TRIGGER_LABEL = {
  NO_RESPONSE: "무응답",
  PUSH_FAILED: "발송 실패",
  MANUAL: "담당자 요청",
  HELP_REQUEST: "도움 요청",
  UNOBSERVED: "상태를 볼 수 없음",
} as const satisfies Record<EmergencyCallTrigger, string>;

/**
 * `AD-061`(모의 119 접수 화면) 링크. 기본 주소는 환경변수 `ADMIN_WEB_BASE_URL`입니다(풀스택 결정 2026-12-04).
 * 화면의 경로는 #137이 정하므로 이 경로(`/mock-119`)는 `[제안]`입니다. 사건 ID(UUID)만 붙이고 개인정보는 싣지 않습니다.
 */
export const ADMIN_WEB_BASE_URL_ENV = "ADMIN_WEB_BASE_URL";
export const ADMIN_CALL_PATH = "/mock-119";

export function adminCallLink(baseUrl: string, incidentId: string): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(`환경변수를 확인해 주세요: ${ADMIN_WEB_BASE_URL_ENV}`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${ADMIN_CALL_PATH}?incidentId=${encodeURIComponent(incidentId)}`;
}

/** 한국 시간 `YYYY-MM-DD HH:mm`. */
function kstLabel(at: Date): string {
  const day = kstDateKey(at);
  return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)} ${kstTimeLabel(at)}`;
}

/**
 * 관리자 모의 낙상(F-ADM-05)으로 만든 사건의 메시지 첫머리(명세 06장 8-7, 부록 B 296번). 실제 감지에서 온 신고와 채널에서 바로 구분하려는 것입니다.
 * 메시지의 다른 항목은 같습니다. 고정 문구라 계약(`Mock119Message`)의 허용 목록 필드가 아닙니다.
 */
export const MOCK_FALL_MESSAGE_PREFIX = "[모의 낙상]";

/** 시각은 계약이 오프셋을 붙인 ISO 8601을 요구하므로 변환해 검사합니다. */
export type Mock119MessageInput =
  | { kind: "ACCEPT"; displayNo: string; trigger: EmergencyCallTrigger; detectedAt: Date; retryCount: number; adminLink: string }
  | { kind: "RECOVERED"; displayNo: string; recoveredAt: Date; adminLink: string };

/**
 * 메시지 본문을 만듭니다. 계약(`Mock119Message`, strictObject)으로 먼저 검사해 모르는 필드가 있으면 던지고, 2000자를 넘으면 던집니다.
 * 정상 회복 메시지(#109가 부름)도 같은 함수로 만듭니다. `isMockFall`이면 첫머리에 `[모의 낙상]`을 붙입니다(관리자 모의 낙상 사건, #415).
 */
export function renderMock119Message(input: Mock119MessageInput, options: { isMockFall?: boolean } = {}): string {
  const parsed = Mock119Message.parse(
    input.kind === "ACCEPT"
      ? { ...input, detectedAt: input.detectedAt.toISOString() }
      : { ...input, recoveredAt: input.recoveredAt.toISOString() },
  );
  const lines =
    parsed.kind === "ACCEPT"
      ? [
          "[모의 119 신고]",
          `- 사건 번호: ${parsed.displayNo}`,
          `- 접수 사유: ${TRIGGER_LABEL[parsed.trigger]} (${parsed.trigger})`,
          `- 감지 시각: ${kstLabel(new Date(parsed.detectedAt))} (한국 시간)`,
          `- 재전송 횟수: ${parsed.retryCount}`,
          `- 접수 내역: ${parsed.adminLink}`,
        ]
      : [
          "[모의 119 신고] 정상 회복",
          `- 사건 번호: ${parsed.displayNo}`,
          `- 회복 판정 시각: ${kstLabel(new Date(parsed.recoveredAt))} (한국 시간)`,
          `- 접수 내역: ${parsed.adminLink}`,
        ];
  if (options.isMockFall) {
    lines[0] = `${MOCK_FALL_MESSAGE_PREFIX} ${lines[0]}`;
  }
  const content = lines.join("\n");
  if (content.length > DISCORD_CONTENT_MAX) {
    throw new Error(`모의 119 메시지가 ${DISCORD_CONTENT_MAX}자를 넘습니다`);
  }
  return content;
}
