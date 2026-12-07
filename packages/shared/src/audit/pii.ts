import { SENSITIVE_KEY_WORDS } from "../redact.js";

// 감사 로그의 `detail`에 개인정보 값이 들어가지 않게 막습니다(명세 7장 4-8, F-OPS-05 "개인정보 값 자체는 남기지 않습니다").
// 키 이름은 로거의 가림 낱말(redact.ts)을 쓰되, 로거는 "끝나는" 키만 가리지만 여기서는 "들어 있는" 키(`addressDetail` 등)도 막습니다.
// 값은 전화번호 모양만 추가로 봅니다.
// 이름·주소처럼 값만으로는 알아볼 수 없는 것은 키 이름 검사에 기댑니다. 그래서 `detail`에는 ID와 개수 같은 값만 넣습니다.

const MAX_DEPTH = 8;

const isSensitiveDetailKey = (key: string) => {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_WORDS.some((word) => lower.includes(word));
};

/**
 * 국내 전화번호 모양(010-1234-5678, 02-123-4567, 01012345678).
 * 앞뒤가 숫자·영문자·`-`이면 전화번호로 보지 않습니다. UUID와 16진수 ID는 숫자 사이에 a~f가 섞여 있어,
 * 영문자를 빼고 보면 무작위 UUID의 0.24%가 전화번호 모양으로 걸립니다(예: `…-b081-0206141d6724`의 `081-0206141`).
 * 한글이나 빈칸, 문장 부호에 붙은 번호는 그대로 걸립니다.
 */
const PHONE_LIKE = /(?<![0-9A-Za-z-])0\d{1,2}-?\d{3,4}-?\d{4}(?![0-9A-Za-z-])/;

export class AuditDetailError extends Error {
  constructor(readonly path: string, readonly reason: "SENSITIVE_KEY" | "PHONE_LIKE_VALUE" | "TOO_DEEP") {
    super(`감사 로그 detail에 넣을 수 없는 값입니다: ${path} (${reason})`);
    this.name = "AuditDetailError";
  }
}

function walk(value: unknown, path: string, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new AuditDetailError(path, "TOO_DEEP");
  }
  if (typeof value === "string") {
    if (PHONE_LIKE.test(value)) {
      throw new AuditDetailError(path, "PHONE_LIKE_VALUE");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(item, `${path}[${i}]`, depth + 1));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (isSensitiveDetailKey(key)) {
        throw new AuditDetailError(childPath, "SENSITIVE_KEY");
      }
      walk(item, childPath, depth + 1);
    }
  }
}

/**
 * `detail`을 JSON으로 만들 수 있는 값으로 정리해 돌려줍니다. 개인정보로 보이는 키나 값이 있으면 `AuditDetailError`를 던집니다.
 * 오류 메시지에는 값을 넣지 않고 위치(키 경로)만 넣습니다.
 */
export function sanitizeDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  if (detail === undefined) {
    return {};
  }
  const json = JSON.parse(JSON.stringify(detail)) as Record<string, unknown>;
  walk(json, "", 0);
  return json;
}
