// 공통 규약 5-3: 성공 `{ data, meta: { traceId } }`, 목록은 `meta.nextCursor` 추가, 실패 `{ error: { code, message, details, traceId } }`.
export interface Meta {
  traceId: string;
  nextCursor?: string | null;
  serverTime?: string;
  [key: string]: unknown;
}

export interface Envelope<T> {
  data: T;
  meta: Meta;
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: unknown;
    traceId: string;
  };
}

export function ok<T>(traceId: string, data: T, extraMeta: Record<string, unknown> = {}): Envelope<T> {
  return { data, meta: { ...extraMeta, traceId } };
}

export function okList<T>(traceId: string, items: T[], nextCursor: string | null): Envelope<T[]> {
  return { data: items, meta: { nextCursor, traceId } };
}

export function errorBody(traceId: string, code: string, message: string, details: unknown = null): ErrorEnvelope {
  return { error: { code, message, details, traceId } };
}
