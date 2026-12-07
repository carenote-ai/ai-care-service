// 여러 형식이 함께 쓰는 값 모양 (규약 5-4).
import { z } from "zod";

/** ID는 UUID 문자열. */
export const Uuid = z.uuid();

/** 시각은 오프셋을 붙인 ISO 8601 (`2026-11-30T14:25:00+09:00`). `Z`도 받습니다. */
export const DateTime = z.iso.datetime({ offset: true });

/** 날짜 `YYYY-MM-DD`. */
export const DateOnly = z.iso.date();

/** 시:분 `HH:mm`. */
export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * 받는 쪽은 옛 형식과 새 형식을 둘 다 읽습니다(회의1202 14번).
 * 그래서 메시지와 이벤트의 객체는 모르는 키를 거부하지 않고 남겨 둡니다.
 * 새 필드는 선택(optional)으로 더하고, 뜻이 바뀌면 `version`을 올립니다.
 */
export const looseObject = z.looseObject;

/**
 * 앱 버전 `X-App-Version`과 최소 지원 버전·보안 차단 버전 설정 값의 형식 (명세 6장 1, 부록 B 257번).
 * Android `versionName`의 `주.부.수` 숫자 세 개. APK 파일 이름의 `versionCode`와는 다른 값입니다.
 */
export const AppVersion = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
export type AppVersion = z.infer<typeof AppVersion>;

/** 형식이 맞으면 `[주, 부, 수]`, 아니면 `null`. 형식이 아닌 헤더는 헤더가 없는 것으로 봅니다. */
export function parseAppVersion(value: string | null | undefined): [number, number, number] | null {
  if (value === null || value === undefined || !AppVersion.safeParse(value).success) return null;
  const [major, minor, patch] = value.split(".").map(Number) as [number, number, number];
  return [major, minor, patch];
}

/** 앞자리부터 숫자로 견줍니다(`1.10.0` > `1.9.0`). `a`가 낮으면 음수, 같으면 0, 높으면 양수. */
export function compareAppVersion(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** 요청 헤더 이름 (규약 5-3, 명세 6장 1·3-3). */
export const HEADERS = {
  /** 앱 셸, 감지 앱, 대상자 폰 앱이 모든 요청에 싣는 자기 버전 (부록 B 110번). */
  APP_VERSION: "X-App-Version",
  /** 로그인 전 긴급 띠 조회의 `ackToken` (부록 B 190번, 보안 확인 전). */
  ACK_TOKEN: "X-Ack-Token",
} as const;

/**
 * 커서 방식 목록의 쿼리 (규약 5-3, 명세 6장 1). `?cursor=…&limit=20`, 최대 100. 오프셋은 쓰지 않습니다.
 * 다음 쪽은 응답의 `meta.nextCursor`로 줍니다. 쿼리 값은 문자열로 오므로 `limit`은 숫자로 바꿔 읽습니다.
 */
export const CursorQuery = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type CursorQuery = z.infer<typeof CursorQuery>;
