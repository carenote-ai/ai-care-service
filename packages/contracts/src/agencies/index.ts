// 기관 목록 API의 형식 (명세 02 F-RCP-01, 06장 2-2 `GET /agencies`, 07장 4-2 `agencies`, 이슈 #86).
// 응답은 `{ data: …[], meta: { nextCursor, traceId } }`입니다(규약 5-3). 쿼리는 `CursorQuery`(`?cursor=…&limit=20`)입니다.
//
// - 인증 없이 부르면(가입 화면 `CM-020`의 소속 기관 선택) `AgencyOption`(ID와 이름)만 줍니다. 대표 이메일·전화는 싣지 않습니다.
// - 관리자 토큰으로 부르면 `AgencyListItem`(전체 항목)을 줍니다. 대상자 등록(#91)의 소속 기관 선택이 씁니다.
// 필드 이름은 07장 `agencies` 컬럼을 camelCase로 옮겼습니다(`report_email` → `reportEmail`). 명세 반영 PR 전까지 `[제안]`.
// 기관 등록·수정(`POST /agencies`, `PATCH /agencies/{agencyId}`, `AD-030`)은 `P1` #173이 더합니다.
import { z } from "zod";
import { Uuid } from "../common.js";

/** 인증 없이 부른 `GET /agencies`의 `data[]` 한 항목. ID와 이름만입니다(허용 목록. 서버 시험이 다른 키가 없는지 확인합니다). */
export const AgencyOption = z.looseObject({
  id: Uuid,
  name: z.string(),
});
export type AgencyOption = z.infer<typeof AgencyOption>;

/** 관리자 토큰으로 부른 `GET /agencies`의 `data[]` 한 항목. */
export const AgencyListItem = z.looseObject({
  id: Uuid,
  sido: z.string(),
  sigungu: z.string(),
  name: z.string(),
  /** 기관용 보고서 수신 주소. 관리자만 봅니다. */
  reportEmail: z.string(),
  /** 기관 대표 전화. */
  phone: z.string(),
});
export type AgencyListItem = z.infer<typeof AgencyListItem>;
