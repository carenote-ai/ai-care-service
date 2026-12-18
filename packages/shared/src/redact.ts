// 로그에 남기면 안 되는 값을 키 이름으로 가립니다. (공통 규약 10장, 명세 부록 B 235번)
// 메모·자유 입력값은 가리는 키를 늘리지 않고 로그에 싣지 않는 것이 원칙입니다(보안 파트 답 #308 B 235, 이슈 #641).
export const REDACTED = "[REDACTED]";

/** 키가 이 낱말이거나 이 낱말로 끝나면 값을 가립니다. (`accessToken`, `fcmToken`, `guardianPhone` 등) */
export const SENSITIVE_KEY_WORDS = [
  "name",
  "phone",
  "address",
  // 읍·면·동까지의 주소(`addressRegion`, 기기 등록 응답 #96). `region`만으로 끝나 위 낱말에 걸리지 않아 따로 둡니다.
  "addressregion",
  "rrn",
  "token",
  "password",
  "authorization",
  "cookie",
  "prompt",
  // 생년월일·이메일(보안 파트 답 #308 B 235, 이슈 #641). `birthDate`·`reportEmail`·`adminEmail`처럼 끝나는 키도 잡힙니다.
  "birthdate",
  "birth_date",
  "email",
] as const;

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_WORDS.some((word) => lower.endsWith(word));
}

const MAX_DEPTH = 8;

/** 객체·배열을 돌며 민감한 키의 값을 `[REDACTED]`로 바꾼 사본을 돌려줍니다. 원본은 바꾸지 않습니다. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return REDACTED;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    // 예외 메시지에는 입력값(전화번호, 토큰 등)이 섞일 수 있어 남기지 않습니다. 종류와 코드만 남깁니다.
    const code = (value as { code?: unknown }).code;
    return typeof code === "string" ? { errType: value.constructor.name, errCode: code } : { errType: value.constructor.name };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1);
  }
  return out;
}
