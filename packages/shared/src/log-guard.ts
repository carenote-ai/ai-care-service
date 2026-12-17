import { isSensitiveKey, REDACTED } from "./redact.js";

// 로그 금지 항목 검사 (공통 규약 10, 명세 02 F-OPS-03, 이슈 #168 할 일 2).
// 세 서비스(API·워커·DLQ 처리기)의 로그 시험이 같은 기준으로 쓰도록 한 곳에 둡니다.
// 금지: 이름, 주민등록번호, 전화번호, 주소, 토큰, 비밀번호, LLM 프롬프트 원문.
//  - 키 이름으로: 민감한 키(`isSensitiveKey`)의 값은 `[REDACTED]`여야 합니다.
//  - 값 모양으로: 휴대전화·주민등록번호 모양이 없어야 합니다.
//  - 시험이 넣은 값으로: 시험이 요청·환경변수에 넣은 실제 값(이름, 토큰, DB 비밀번호 등)이 어디에도 없어야 합니다.

// 앞뒤가 숫자가 아닐 때만 봅니다. 주민등록번호는 하이픈이 있는 모양만 봅니다(13자리 숫자는 밀리초 시각과 겹침).
const PHONE_PATTERN = /(?<!\d)01[016789]-?\d{3,4}-?\d{4}(?!\d)/;
const RRN_PATTERN = /(?<!\d)\d{6}-[1-4]\d{6}(?!\d)/;

function sensitiveKeyValues(value: unknown, path: string, out: string[], depth = 0): void {
  if (value === null || typeof value !== "object" || depth > 8) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (isSensitiveKey(key) && child !== REDACTED && child !== null) {
      out.push(`민감한 키 ${at}의 값이 가려지지 않음`);
      continue;
    }
    sensitiveKeyValues(child, at, out, depth + 1);
  }
}

/**
 * 로그 글(한 줄에 JSON 하나, JSON이 아닌 줄도 섞일 수 있음)에서 금지 항목을 찾아 사유 목록을 돌려줍니다. 없으면 빈 배열.
 * 사유에는 찾은 값을 적지 않고 줄 번호와 키 이름만 적습니다.
 */
export function findForbiddenLogContent(logText: string, forbiddenValues: readonly string[] = []): string[] {
  const problems: string[] = [];
  logText.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") {
      return;
    }
    const at = `${index + 1}번째 줄`;
    if (line.startsWith("{")) {
      try {
        const found: string[] = [];
        sensitiveKeyValues(JSON.parse(line), "", found);
        problems.push(...found.map((p) => `${at}: ${p}`));
      } catch {
        // JSON이 아닌 줄은 아래 값 검사만 합니다.
      }
    }
    if (PHONE_PATTERN.test(line)) {
      problems.push(`${at}: 전화번호 모양`);
    }
    if (RRN_PATTERN.test(line)) {
      problems.push(`${at}: 주민등록번호 모양`);
    }
    forbiddenValues.forEach((value, i) => {
      if (value !== "" && line.includes(value)) {
        problems.push(`${at}: 금지 값 ${i + 1}번`);
      }
    });
  });
  return problems;
}
