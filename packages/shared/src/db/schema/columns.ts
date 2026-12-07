// 모든 테이블이 함께 쓰는 컬럼 도우미 (명세 7장 1, 공통 규약 9).
import { timestamp, uuid } from "drizzle-orm/pg-core";

/** 타임존 포함 시각. DB에는 UTC로 저장합니다. */
export const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * 기본 컬럼 `id`(UUID), `created_at`, `updated_at`.
 * `updated_at`은 DB 트리거(`set_updated_at`)가 DB 시각으로 다시 씁니다. 상태 변경의 조건으로 쓰지 않습니다.
 */
export const baseColumns = () => ({
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** zod enum의 값 목록을 Drizzle `text(..., { enum })`가 받는 형태로 바꿉니다. */
export function values<T extends string>(e: { options: readonly T[] }): [T, ...T[]] {
  return [...e.options] as [T, ...T[]];
}
